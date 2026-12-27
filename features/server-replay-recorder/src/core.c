/*
 * Server-side round replay recorder -- shared core (see core.h for layout).
 *
 * Captures the whole battlefield from inside the dedicated server as
 * newline-delimited JSON in the bf42plus client recorder's format, played by
 * tools/bf1942-models/viewer/replay-recording.js. Two capture surfaces
 * (stage 3, lnxded today):
 *
 *   1. The world, sampled from the object manager's registered-object map
 *      and the player list: root object transforms, ARMOR hit points, moving
 *      parts (RotationalBundle: turrets, gun mounts, airplane propellers),
 *      engines (revs/gear: the sound note), soldiers' bodies and aim, seats,
 *      bots' AI LOD, control points, projectiles in flight, the animation
 *      state table and the two sides' tickets. REC_TICK=1 (lnxded) samples on
 *      the game thread after a simulated tick (the GameServer::simulateFrame
 *      vtable slot), every tick at 30 Hz; REC_TICK=0 (w32ded) polls from a
 *      sampler thread through safe reads.
 *   2. Inline detours on the game thread capture what the server BUILDS for
 *      clients: GameEventManager::addEventToSendQueue (every game event:
 *      createPlayer with the real kit, pickupKit, enter/exitVehicle, kills
 *      with the weapon, chat, radio, tickets' game flow),
 *      FireArms::fireBarrel (every round any player or bot fires),
 *      BFPlayer::addBulletsGivingDamage (each accuracy hit: hg) and
 *      GameServer::handleCollisionForProjectile, wrapped (each projectile
 *      collision, the game.drawDebug segment: i). In tick
 *      mode two more GameServer vtable slots: destroyObject (an object's end
 *      with no client connected) and handleChatMessage (each chat line,
 *      whole, whoever is connected to be sent it).
 *
 * Everything about a target's layout is read out of its binary and lives in
 * the target's `struct rec_target` (each field's comment in core.h names the
 * accessor or ctor it was read from; addresses in README.md).
 *
 * Config: <cwd>/mods/bf1942/settings/recorder.con, one key per line:
 *   recordReplays 1        off unless present
 *   replaySampleHz 30      samples per second; tick mode rounds it to a
 *                          whole number of 30 Hz ticks (client recorder: 10)
 *   recordHits 1           an hg line per accuracy hit the server credits
 *                          (BFPlayer::addBulletsGivingDamage); 0 turns it off
 *   recordImpacts 1        an i line per projectile collision (the
 *                          game.drawDebug line); 0 turns it off
 * RECORDER_DEBUG=1 in the environment prints one diagnostic line every 5 s.
 * Writes replays/replay_<unixts>[-<n>].ndjson under the server's cwd, one
 * file per round.
 */

#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <ctype.h>
#include <math.h>
#include <time.h>

#include "core.h"

#if REC_TICK
#include <pthread.h>
#include <signal.h>
#include <setjmp.h>
#include <unistd.h>
#endif

/* Faulted samples or hooks one file may have (g_faults, zeroed when a file
 * opens): a stray one now and then over days is not a reason to stop, this
 * many in one level is. Tick mode counts them in recorder_core_tick, thread
 * mode in recorder_core_fault. */
#define MAX_FAULTS 64

#if !defined(REC_STAGE3)
#error "build must define REC_STAGE3 (1 = lnxded stage-3 target, 0 = stage-1 w32ded)"
#endif

const struct rec_target *T;

/* --- config ------------------------------------------------------------ */

static volatile int g_on = 0;
static int g_hz = 10;
int g_rec_hits = 1;             /* recordHits: an hg line per credited hit */
int g_rec_impacts = 1;       /* recordImpacts: an i line per projectile collision */
int g_debug = 0;
volatile int g_hook_active = 0;  /* addEventToSendQueue patched (the lnxded
                                  * detour installer sets it) */

/* recorder.con, looked for in the mod's settings folder and then the cwd:
 * sets g_on and g_hz. Read once, at load; with no file recording stays off. */
static void read_config(void)
{
    g_debug = getenv("RECORDER_DEBUG") != 0;
    const char *paths[] = {
        "mods/bf1942/settings/recorder.con",
        "recorder.con",
    };
    for (unsigned i = 0; i < sizeof(paths) / sizeof(paths[0]); i++) {
        FILE *f = fopen(paths[i], "r");
        if (!f) continue;
        char line[256];
        while (fgets(line, sizeof(line), f)) {
            char key[128];
            float value = 0.0f;
            if (sscanf(line, " %127s %f", key, &value) != 2) continue;
            for (char *p = key; *p; p++) *p = (char)tolower((unsigned char)*p);
            if (!strcmp(key, "recordreplays")) g_on = value != 0.0f;
            else if (!strcmp(key, "replaysamplehz")) {
                if (value >= 1.0f && value <= 30.0f) g_hz = (int)value;
            }
            else if (!strcmp(key, "recordhits")) g_rec_hits = value != 0.0f;
            else if (!strcmp(key, "recordimpacts")) g_rec_impacts = value != 0.0f;
        }
        fclose(f);
        fprintf(stderr, "recorder: config %s: recordReplays %d, %d Hz, recordHits %d, recordImpacts %d\n",
                paths[i], g_on, g_hz, g_rec_hits, g_rec_impacts);
        return;
    }
    fprintf(stderr, "recorder: no recorder.con; recording off\n");
}

/* --- output ------------------------------------------------------------ */

/* The clock every line shares: 0 at file open, so both writers agree and the
 * viewer's sanity gate (LONGEST_RECORDING, 12 h) stays happy. The sampler
 * seeds g_t0; the game-thread hooks read it (0 until then: they buffer). */
static double g_t0 = 0.0;

/* An ISO-8859-1 byte string as a JSON string's contents, the client
 * recorder's law (bf42plus replay.cpp jsonEscape): a name's high bytes
 * become \u00XX, so the file stays UTF-8 and the viewer's name decoding gets
 * the bytes the server holds ("Julius Haiüller", not a raw 0xfc). */
static void json_escape(const char *in, char *out, size_t cap)
{
    size_t o = 0;
    for (const char *p = in; *p && o + 7 < cap; p++) {
        unsigned char c = (unsigned char)*p;
        if (c == '"' || c == '\\') { out[o++] = '\\'; out[o++] = c; }
        else if (c < 0x20 || c >= 0x7f) o += (size_t)snprintf(out + o, cap - o, "\\u%04x", c);
        else out[o++] = (char)c;
    }
    out[o] = 0;
}

/* A template's name, ready to sit inside a JSON string. */
static void tmpl_name_json(uintptr_t tmpl, char *out, size_t cap)
{
    char raw[128];
    T->read_template_name(tmpl, raw, sizeof(raw));
    json_escape(raw, out, cap);
}

/* The next file's name: replays/replay_<unix>[-<n>].ndjson, never one on
 * disk (a file split off in the same second as the last one opened must not
 * truncate it) and never one this process already handed out (tick mode
 * names a file before its writer creates it). */
static void next_file_name(char *name, size_t cap)
{
    static long last_ts;
    static int last_n;
    long ts = (long)time(0);
    int n = ts == last_ts ? last_n + 1 : 0;
    for (; n < 100; n++) {
        if (n) snprintf(name, cap, "replays/replay_%ld-%d.ndjson", ts, n);
        else snprintf(name, cap, "replays/replay_%ld.ndjson", ts);
        FILE *exists = fopen(name, "r");
        if (!exists) break;
        fclose(exists);
    }
    last_ts = ts;
    last_n = n;
}

/* A file's first record: the format version, the game (every target is a
 * BF1942 dedicated server; bfstats keeps each game's recordings apart,
 * features/bfv-through-bfstats), the target's "plus" string, the local start
 * time and the sample rate. */
static void header_line(char *out, size_t cap)
{
    char iso[64];
    time_t now = time(0);
    strftime(iso, sizeof(iso), "%Y-%m-%dT%H:%M:%S", localtime(&now));
    snprintf(out, cap,
             "{\"k\":\"h\",\"v\":%d,\"game\":\"bf1942\",\"plus\":\"%s\","
             "\"start\":\"%s\",\"hz\":%d}", T->header_version, T->header_plus,
             iso, g_hz);
}

/* Both modes: no line is written to disk where it is made. Tick mode makes
 * them on the game thread (the tick sample, the event and fire hooks),
 * thread mode on the sampler thread and in the game thread's detours; a slow
 * or stalled disk must not hold up either, least of all the game. Lines go
 * into an in-memory queue; a writer thread swaps it out a few times a second
 * and writes it. Opening and closing a file are markers in the same stream (a
 * line starting \x01; JSON lines never hold a raw control byte), so a split
 * lands between the right two lines. The write lock guards only the queue. */
typedef struct { char *p; size_t n, cap; } Buf;

static Buf g_q[2];          /* g_q[g_qcur] fills, the other drains */
static int g_qcur;
static int g_open;          /* a file is open, as the producer sees it */
static Buf g_sbuf;          /* the current tick sample's lines */
static int g_in_sample;     /* tick mode's game thread: lines go to g_sbuf */
#if !REC_TICK
/* Thread mode: set on the sampler thread alone while it samples, so its
 * lines go to g_sbuf and reach the queue under one lock at the sample's end.
 * Taking the lock a line, hundreds of times a sample, could keep a
 * game-thread hook waiting for the whole sample (locks are not fair). */
static __thread int t_in_sample;
#define IN_SAMPLE (g_in_sample || t_in_sample)
#else
#define IN_SAMPLE g_in_sample
#endif
static volatile int g_drain_busy;   /* drain_once's own lock (a spin flag) */
static FILE *g_wfile;       /* the writer's file */
static volatile int g_writer_quit;
static volatile uint32_t g_q_dropped;
static int g_faults;        /* faulted samples and hooks, this file */

/* Append n bytes, growing the buffer. When it cannot grow the bytes are
 * dropped and g_q_dropped counts it (the perf line reports the count). For
 * a g_q buffer the caller holds the write lock; g_sbuf is the game thread's
 * alone. */
static void buf_put(Buf *b, const char *s, size_t n)
{
    if (b->n + n > b->cap) {
        size_t cap = b->cap ? b->cap : 1 << 16;
        while (cap < b->n + n) cap *= 2;
        /* 64 MB of undrained lines: the disk is gone; drop rather than grow. */
        if (cap > (64u << 20)) { g_q_dropped++; return; }
        char *p = realloc(b->p, cap);
        if (!p) { g_q_dropped++; return; }
        b->p = p;
        b->cap = cap;
    }
    memcpy(b->p + b->n, s, n);
    b->n += n;
}

static void put_line(Buf *b, const char *line)
{
    buf_put(b, line, strlen(line));
    buf_put(b, "\n", 1);
}

/* With the write lock held: the sample's lines so far go to the queue (a
 * file open or close must come after them). */
static void sbuf_commit_locked(void)
{
    if (g_sbuf.n) buf_put(&g_q[g_qcur], g_sbuf.p, g_sbuf.n);
    g_sbuf.n = 0;
}

static int file_is_open(void) { return g_open; }

/* With the write lock held: queue the open marker (\x01O<name>) and the
 * header line. The writer thread names and creates the file when it
 * reaches the marker: no disk access here, where the lock is held and the
 * game thread may be waiting for it. */
static void file_open_locked(void)
{
    sbuf_commit_locked();
    char line[512];
    put_line(&g_q[g_qcur], "\x01O");
    header_line(line, sizeof(line));
    put_line(&g_q[g_qcur], line);
    g_open = 1;
    g_faults = 0;
}

/* With the write lock held: queue the end record (stamped t) and the close
 * marker (\x01C). Nothing when no file is open. */
static void file_close_locked(double t)
{
    sbuf_commit_locked();
    if (!g_open) return;
    char line[64];
    snprintf(line, sizeof(line), "{\"k\":\"end\",\"t\":%.3f}", t);
    put_line(&g_q[g_qcur], line);
    put_line(&g_q[g_qcur], "\x01" "C");
    g_open = 0;
}

/* With the write lock held. Inside a tick sample the line joins the
 * sample's own in g_sbuf; otherwise it goes straight to the queue. Dropped
 * when no file is open. */
static void write_line_locked(const char *line)
{
    if (!g_open) return;
    put_line(IN_SAMPLE ? &g_sbuf : &g_q[g_qcur], line);
}

/* With the write lock held, from any thread: a line that is not part of a
 * sample goes straight to the queue, whatever the game thread is doing. */
static void queue_line_locked(const char *line)
{
    if (g_open) put_line(&g_q[g_qcur], line);
}

/* One line of output. Takes the write lock unless it is the game thread
 * inside a sample, so a caller that holds the lock uses write_line_locked. */
static void write_line(const char *line)
{
    if (IN_SAMPLE) {   /* the sampling thread, inside the sample: no lock needed */
        if (g_open) put_line(&g_sbuf, line);
        return;
    }
    T->rec_lock();
    write_line_locked(line);
    T->rec_unlock();
}

/* The writer: one drained buffer, file markers acted on in order. */
static void drain_buffer(Buf *b)
{
    size_t i = 0;
    while (i < b->n) {
        if (b->p[i] == '\x01') {
            char *nl = memchr(b->p + i, '\n', b->n - i);
            size_t end = nl ? (size_t)(nl - b->p) : b->n;
            if (b->p[i + 1] == 'O') {
                char name[256];
                if (g_wfile) fclose(g_wfile);
                T->make_replays_dir();
                next_file_name(name, sizeof(name));
                g_wfile = fopen(name, "w");
                if (g_wfile) fprintf(stderr, "recorder: recording to %s\n", name);
                else fprintf(stderr, "recorder: cannot open %s\n", name);
            } else if (b->p[i + 1] == 'C') {
                if (g_wfile) fclose(g_wfile);
                g_wfile = 0;
            }
            i = end + 1;
            continue;
        }
        char *m = memchr(b->p + i, '\x01', b->n - i);
        size_t end = m ? (size_t)(m - b->p) : b->n;
        if (g_wfile) fwrite(b->p + i, 1, end - i, g_wfile);
        i = end;
    }
    b->n = 0;
    if (g_wfile) fflush(g_wfile);
}

/* Swap the queue out and write it. g_drain_busy keeps the exit drain and
 * the writer thread from interleaving; while the other one is draining this
 * waits up to `ticks` 30 Hz ticks (-1: for as long as it takes, the writer
 * itself) and then gives up: the other may be stuck on a stalled disk, or
 * dead (a Windows process exit kills the writer wherever it stood before the
 * DLL's detach runs). 0 when it did not drain. */
static int drain_try(int ticks)
{
    while (__sync_lock_test_and_set(&g_drain_busy, 1)) {
        if (ticks == 0) return 0;
        if (ticks > 0) ticks--;
        T->rec_sleep();
    }
    if (T->rec_trylock) {
        if (!T->rec_trylock()) { __sync_lock_release(&g_drain_busy); return 0; }
    } else {
        T->rec_lock();
    }
    int full = g_qcur;
    g_qcur ^= 1;
    T->rec_unlock();
    drain_buffer(&g_q[full]);
    __sync_lock_release(&g_drain_busy);
    return 1;
}

static void drain_once(void) { (void)drain_try(-1); }

static void drain_step(void *arg) { (void)arg; drain_once(); }

/* The writer thread: drains the queue to disk about four times a second
 * until shutdown sets g_writer_quit. A fault in a drain (the target's guard,
 * where it has one) loses that drain's lines, not the server. */
static void *writer(void *arg)
{
    (void)arg;
    while (!g_writer_quit) {
        for (int i = 0; i < 8 && !g_writer_quit; i++) T->rec_sleep();
        if (T->run_guarded) {
            if (!T->run_guarded(drain_step, 0)) __sync_lock_release(&g_drain_busy);
        } else {
            drain_once();
        }
    }
    return 0;
}



/* Everything written so far, on disk now: the end of a round (the lnxded
 * server restarts its process right after ENDMAP, without exit handlers).
 * On the game thread, so a writer stuck on a stalled disk is waited for a
 * second at most; then the tail is lost, not the server's time. */
static void out_sync(void)
{
    drain_try(30);
    drain_try(30);   /* the other buffer too, if the writer swapped meanwhile */
}

/* --- reads ------------------------------------------------------------------- */

#if REC_TICK
/* Set by the tick sample, on the game thread, inside the fault guard: the
 * world is the game thread's and stands still while it reads, so a plain
 * load is exact; a bad pointer faults into the guard, not the server. */
static int g_direct;
/* Set only while such a load (or a call into the game the sample makes) is
 * under way: the guard cuts a sample short only for a fault there. A fault
 * anywhere else in the sample (malloc on a heap the game broke, stdio) may
 * hold libc's locks; jumping out of it would hang the game thread at its
 * next malloc, and a hung server is worse than a crashed one. */
static volatile int g_in_read;
#endif

/* Every read of the server's memory. 1 when dst was filled. A plain load
 * while g_direct is set, the target's safe read otherwise (the sampler
 * thread, and the hooks outside a sample). */
static int rd(void *dst, size_t len, uintptr_t addr)
{
#if REC_TICK
    if (g_direct) {
        if (addr < 0x1000) return 0;
        g_in_read = 1;
        memcpy(dst, (const void *)addr, len);
        g_in_read = 0;
        return 1;
    }
#endif
    return T->safe_read(dst, len, addr);
}

/* 0 when the read fails, so a pointer that could not be read fails the
 * caller's range test (0x1000, or the target's min_addr) and is not
 * followed. */
uint32_t read_u32(uintptr_t addr)
{
    uint32_t v = 0;
    rd(&v, 4, addr);
    return v;
}

/* A NUL-terminated string's bytes at `chars` (an SGI std::string's one
 * pointer), read through rd: a direct read in the tick sample. */
static void read_chars(uintptr_t chars, char *out, size_t cap)
{
    out[0] = 0;
    if (chars < 0x1000 || cap < 2) return;
    size_t n = 0;
    while (n + 1 < cap) {
        char c;
        if (!rd(&c, 1, chars + n) || !c) break;
        out[n++] = c;
    }
    out[n] = 0;
}

/* --- transforms ------------------------------------------------------------ */

typedef struct { float a[4], b[4], c[4], p[4]; } Mat4;

/* Quaternion from the transform's rows a/b/c (the client recorder's law,
 * bf42plus replay.cpp toQuat). */
static void to_quat(const Mat4 *m, float *q)
{
    float m00 = m->a[0], m01 = m->a[1], m02 = m->a[2];
    float m10 = m->b[0], m11 = m->b[1], m12 = m->b[2];
    float m20 = m->c[0], m21 = m->c[1], m22 = m->c[2];
    float trace = m00 + m11 + m22;
    if (trace > 0.0f) {
        float s = 2.0f * (float)sqrt((double)trace + 1.0f);
        q[3] = 0.25f * s;
        q[0] = (m12 - m21) / s;
        q[1] = (m20 - m02) / s;
        q[2] = (m01 - m10) / s;
    } else if (m00 > m11 && m00 > m22) {
        float s = 2.0f * (float)sqrt(1.0 + (double)m00 - (double)m11 - (double)m22);
        q[3] = (m12 - m21) / s;
        q[0] = 0.25f * s;
        q[1] = (m10 + m01) / s;
        q[2] = (m20 + m02) / s;
    } else if (m11 > m22) {
        float s = 2.0f * (float)sqrt(1.0 + (double)m11 - (double)m00 - (double)m22);
        q[3] = (m20 - m02) / s;
        q[0] = (m10 + m01) / s;
        q[1] = 0.25f * s;
        q[2] = (m21 + m12) / s;
    } else {
        float s = 2.0f * (float)sqrt(1.0 + (double)m22 - (double)m00 - (double)m11);
        q[3] = (m01 - m10) / s;
        q[0] = (m20 + m02) / s;
        q[1] = (m21 + m12) / s;
        q[2] = 0.25f * s;
    }
}

#if REC_STAGE3

/* Quaternions are [x, y, z, w]. The conjugate: a unit quaternion's inverse. */
static void quat_conj(float *o, const float *q)
{
    o[0] = -q[0]; o[1] = -q[1]; o[2] = -q[2]; o[3] = q[3];
}

/* o = a * b (Hamilton product). o must not be a or b. */
static void quat_mul(float *o, const float *a, const float *b)
{
    o[0] = a[3]*b[0] + a[0]*b[3] + a[1]*b[2] - a[2]*b[1];
    o[1] = a[3]*b[1] - a[0]*b[2] + a[1]*b[3] + a[2]*b[0];
    o[2] = a[3]*b[2] + a[0]*b[1] - a[1]*b[0] + a[2]*b[3];
    o[3] = a[3]*b[3] - a[0]*b[0] - a[1]*b[1] - a[2]*b[2];
}

/* A point in m's own frame: its offset from m's position on m's rows. */
static void local_pos(const Mat4 *m, const float *p, float *out)
{
    float dx = p[0] - m->p[0], dy = p[1] - m->p[1], dz = p[2] - m->p[2];
    out[0] = dx * m->a[0] + dy * m->a[1] + dz * m->a[2];
    out[1] = dx * m->b[0] + dy * m->b[1] + dz * m->b[2];
    out[2] = dx * m->c[0] + dy * m->c[1] + dz * m->c[2];
}

/* The root of `obj`'s parent chain: parent at obj_parent_off (getRootParent
 * 0x0818d4b0), root flag byte at obj+7 bit 1. Bounded walk. */
static uintptr_t root_of(uintptr_t obj)
{
    uintptr_t root = obj;
    for (int depth = 0; depth < 32; depth++) {
        if ((read_u32(root + 4) & 0x02000000u) || root < 0x1000) break;
        uintptr_t parent = read_u32(root + T->obj_parent_off);
        if (parent < 0x1000) break;
        root = parent;
    }
    return root;
}

#endif /* REC_STAGE3 */

/* --- objects --------------------------------------------------------------- */

/* Every root object the map holds (Wake: ~4.6k registered). State persists
 * across samples; a per-sample generation marks who was seen. */
#define MAX_TRACKED 8192
#define FLAG_ROOT 0x02000000u   /* byte at obj+7 bit 1 (getRootParent 0x0818d4b0) */
#define FLAG_DISABLED 1u

typedef struct {
    uint32_t key; /* the registered map's key (the gid) */
    uint32_t nid; /* the networkable's id: what the viewer's ids are
                   * (a stage-1 target without a net-id read keys on the
                   * map key) */
    uint32_t gen;
    int gone;     /* its d is written (nid_taken): the vanish pass writes none */
    float x, y, z, qx, qy, qz, qw;
#if REC_STAGE3
    int has_armor;
    uintptr_t armor_ptr;   /* the Armor component, found once (components map) */
    float hp;
    int32_t last_hit;
#endif
} Tracked;

static Tracked *g_tracked;
static int g_tracked_n;
static uint32_t g_gen;

/* The registry key last given an o record on each net id (65536 entries; a
 * target whose ids are registry keys has none to hand on and its ids above
 * 16 bits are not looked up). Never cleared: an entry is believed only
 * while the tracker still holds that key on that id. */
static uint32_t *g_nid_key;

/* Open-addressing index over g_tracked, keyed by key (linear probe). */
#define HASH_SLOTS (MAX_TRACKED * 2)
static int32_t *g_hash; /* -1 empty, else index into g_tracked */

/* Refill g_hash from g_tracked: after a sample compacted the vanished away,
 * and when a file's state is reset. */
static void hash_rebuild(void)
{
    memset(g_hash, 0xff, sizeof(int32_t) * HASH_SLOTS);
    for (int i = 0; i < g_tracked_n; i++) {
        uint32_t h = (g_tracked[i].key * 0x9e3779b9u) & (HASH_SLOTS - 1);
        for (uint32_t j = h; ; j = (j + 1) & (HASH_SLOTS - 1))
            if (g_hash[j] < 0) { g_hash[j] = (int32_t)i; break; }
    }
}

/* The index into g_tracked for `key`, or -1. `h` is hash_of(key). */
static int hash_find(uint32_t key, uint32_t h)
{
    for (uint32_t i = h; ; i = (i + 1) & (HASH_SLOTS - 1)) {
        int32_t e = g_hash[i];
        if (e < 0) return -1;
        if (g_tracked[e].key == key) return e;
    }
}

/* Point the first free slot from `h` at g_tracked[idx]. It does not look
 * for the key: the caller's hash_find has just missed. */
static void hash_insert(uint32_t key, int idx, uint32_t h)
{
    (void)key;
    for (uint32_t i = h; ; i = (i + 1) & (HASH_SLOTS - 1))
        if (g_hash[i] < 0) { g_hash[i] = (int32_t)idx; return; }
}

static uint32_t hash_of(uint32_t key)
{
    return (key * 0x9e3779b9u) & (HASH_SLOTS - 1);
}

#if REC_STAGE3

/* --- stage 3: an SGI-STL rb-tree find --------------------------------------- */

/* ObjectTemplateManager's map for scalar keys: header-node pointer at
 * `mapaddr`, node count at mapaddr+4; a node: color 0, parent +4, left +8,
 * right +0xc, pair key +0x10, value +0x14. Returns the node's VALUE for
 * `key`, or 0. Bounded to the map's count + 8. (The SGI map-object shape;
 * an MSVC map object is laid out differently -- parameterize here when the
 * w32ded stage-3 port needs it.) */
static uintptr_t rbtree_find_value(uintptr_t mapaddr, uint32_t key);

/* The ObjectTemplate* an event's template id names, or 0: a find in the
 * ObjectTemplateManager's id map at mgr+8. */
static uintptr_t template_by_id(uint32_t tid)
{
    uint32_t mgr = read_u32(T->template_manager_ptr);
    if (mgr < 0x1000) return 0;
    return rbtree_find_value(mgr + (T->tmgr_id_map_off ? T->tmgr_id_map_off : 8), tid);
}

/* The name for a template id an event carries (a kill's weapon, a created
 * object's template). Empty for id 0, an id past 24 bits, or one the
 * manager does not hold. */
static void template_name_by_id(uint32_t tid, char *out, size_t cap)
{
    out[0] = 0;
    if (tid == 0 || tid > 0x00ffffff) return;
    uintptr_t tmpl = template_by_id(tid);
    if (tmpl < 0x1000) return;
    T->read_template_name(tmpl, out, cap);   /* ObjectTemplate::getName 0x081d4c60 */
}

static uintptr_t rbtree_find_value(uintptr_t mapaddr, uint32_t key)
{
    /* Both shapes agree on the first two dwords ({header-node ptr, count})
     * and on the root being header+4. The rest goes through the table's node
     * offsets: SGI {color,parent,left,right,key+0x10,val+0x14} vs MSVC
     * {_Left,_Parent,_Right,key+0xc,val+0x10,_Isnil +0x15}. */
    uint32_t header = read_u32(mapaddr);
    if (header < 0x1000) return 0;
    uint32_t count = read_u32(mapaddr + 4);
    if (count > 100000) return 0;
    uint32_t node = read_u32(header + 4);       /* root */
    uint32_t steps = count + 16;
    while (node >= 0x1000 && steps--) {
        if (T->node_isnil_off && (read_u32(node + T->node_isnil_off) & 1)) break;
        if (node == header) break;
        uint32_t nkey = read_u32(node + T->node_key_off);
        if (nkey == key) return read_u32(node + T->node_value_off);
        node = key < nkey ? read_u32(node + T->node_left_off)
                          : read_u32(node + T->node_right_off);
    }
    return 0;
}

/* --- armor ----------------------------------------------------------------- */

/* Armor holds an object's hit points. The getters read the same offsets as
 * the client's: getHitPoints 0x08173f30 +0x38, getMaxHitPoints 0x08173f20
 * +0x3c, getCriticalDamage 0x081741b0 +0xf0, getLastHitPlayer 0x081740d0
 * +0x14. The Armor component itself is found in the object's component map,
 * the rb-tree at obj_compmap_off (BObject<ICompositeObject>::queryComponent
 * 0x08193fd0's fallback: key armor_iid, SmartPtr value at node+0x14) -- read
 * directly, no virtual call from a thread that is not the game's. */

typedef struct {
    float hitPoints;
    float maxHitPoints;
    float criticalDamage;
    int32_t lastHitPlayer;
} ArmorFields;

/* The four fields of the Armor at `armor`. 0 when the pointer is null or a
 * read fails (an object with no Armor component); *out is zeroed first. */
static int read_armor_at(uintptr_t armor, ArmorFields *out)
{
    memset(out, 0, sizeof(*out));
    if (armor < 0x1000) return 0;
    return rd(&out->hitPoints, 4, armor + T->armor_hp_off)
        && rd(&out->maxHitPoints, 4, armor + T->armor_maxhp_off)
        && rd(&out->criticalDamage, 4, armor + T->armor_crit_off)
        && rd(&out->lastHitPlayer, 4, armor + T->armor_lasthit_off);
}

/* The Armor component, looked up once per object (the pointer lives as long
 * as the object does; the object is gone from the map before it frees). */
static uintptr_t find_armor(uintptr_t obj)
{
    return rbtree_find_value(obj + T->obj_compmap_off, T->armor_iid);
}

/* --- moving parts (v5: jn / j / g lines) ------------------------------------ */

/* A child bundle's own id, numbered once per file: its networkable has no id
 * (getID() 0 for every child; a v4 file keyed them all 0). Keyed by object
 * pointer, re-keyed when the root or the template changes -- an address the
 * allocator handed to an object under another root is a new part. */
#define MAX_PARTS 4096

/* One part and its last written state. The id is a label in the file, so it
 * may grow without bound (every respawned vehicle's parts get new ones); the
 * state lives in the slot, not in an array indexed by id. */
typedef struct {
    uintptr_t obj;
    uint32_t root_nid;
    uintptr_t tmpl;
    int id;
    uint32_t gen;          /* the last sample that saw it */
    int has_j, has_g;      /* a j / g line has been written for this id */
    float qx, qy, qz, qw;  /* the last j */
    float revs, throttle;  /* the last g */
    int gear, eflags;
} Part;

static Part *g_parts;
static int g_parts_n;
static int g_next_part_id = 1;

/* The part for `obj`, re-keyed (a new id) when the root or the template
 * changed under that address. NULL when the table is full of live parts. */
/* Index over g_parts by object pointer (slot + 1; 0 empty): a part is
 * looked up every sample, a linear scan of a few hundred parts each time is
 * O(parts^2) a sample. Rebuilt whenever slots move. */
#define PART_IDX_SLOTS 8192
static uint16_t g_part_idx[PART_IDX_SLOTS];

static uint32_t part_hash(uintptr_t obj) { return ((uint32_t)obj * 0x9e3779b1u) >> 19; }

static void part_idx_rebuild(void)
{
    memset(g_part_idx, 0, sizeof(g_part_idx));
    for (int i = 0; i < g_parts_n; i++) {
        uint32_t h = part_hash(g_parts[i].obj);
        while (g_part_idx[h]) h = (h + 1) & (PART_IDX_SLOTS - 1);
        g_part_idx[h] = (uint16_t)(i + 1);
    }
}

/* *first is set when the part is new or was re-keyed: its jn line is due.
 * `gen` stamps the part as seen this sample (parts_prune reads it). */
static Part *part_of(uintptr_t obj, uint32_t root_nid, uintptr_t tmpl, uint32_t gen, int *first)
{
    *first = 0;
    uint32_t h = part_hash(obj);
    for (; g_part_idx[h]; h = (h + 1) & (PART_IDX_SLOTS - 1)) {
        Part *p = &g_parts[g_part_idx[h] - 1];
        if (p->obj != obj) continue;
        if (p->root_nid != root_nid || p->tmpl != tmpl) {
            memset(p, 0, sizeof(*p));
            p->obj = obj;
            p->root_nid = root_nid;
            p->tmpl = tmpl;
            p->id = g_next_part_id++;
            *first = 1;
        }
        p->gen = gen;
        return p;
    }
    if (g_parts_n >= MAX_PARTS) return 0;
    Part *p = &g_parts[g_parts_n++];
    memset(p, 0, sizeof(*p));
    p->obj = obj;
    p->root_nid = root_nid;
    p->tmpl = tmpl;
    p->id = g_next_part_id++;
    p->gen = gen;
    g_part_idx[h] = (uint16_t)g_parts_n;
    *first = 1;
    return p;
}

/* Drop the slots of parts not seen for about five seconds of samples. */
static void parts_prune(uint32_t gen)
{
    uint32_t stale = (uint32_t)(5 * g_hz);
    int w = 0;
    for (int i = 0; i < g_parts_n; i++) {
        if (gen - g_parts[i].gen > stale) continue;
        if (w != i) g_parts[w] = g_parts[i];
        w++;
    }
    if (w != g_parts_n) {
        g_parts_n = w;
        part_idx_rebuild();
    }
}

/* A new file: no parts, and part ids start at 1 again. */
static void parts_reset(void)
{
    g_parts_n = 0;
    g_next_part_id = 1;
    part_idx_rebuild();
}

/* --- soldiers (st lines) ---------------------------------------------------- */

#define MAX_SOLDIERS 128

typedef struct {
    uint32_t nid;
    int lower, upper, item, bits;
    float pitch, twist;
    int seen;
    int kh_written;              /* a kh entry has been written for him */
    float kh_heat;               /* the last: his jet pack's heat */
    int kh_state;                /* and its state */
    int am_written;              /* an am entry has been written for him */
    int32_t am[4];               /* the last: magazine, reserve, spare magazines, item */
    double am_t;                 /* when it was written */
} SoldierTracked;

static SoldierTracked g_soldiers[MAX_SOLDIERS];
static int g_soldiers_n;
static int g_anim_written;

/* The animation state table, once per file: [index, name, flags], what the
 * client recorder writes from its own copy (the indices are the same: a
 * server state number mapped through a client file's table names the right
 * pose, 2026-10-04). activeAnimationStateMachine holds the states in a
 * vector at asm_states_off (getState 0x083285b0) with each state's flags at
 * state_flags_off (getCurrentStateFlags 0x0832b110), and their names in the
 * std::map<string,int> findState 0x08328610 searches at asm_names_off: an SGI
 * map (header pointer, count), a node's key string at +0x10 and its index at
 * +0x14. With state_clips_off set, a fourth field says which of the state's
 * clip slots hold an animation: bit i for entry i of the AnimationInfo vector
 * addAnimation 0x08329630 fills (at most two; a lone first-person clip is
 * pushed twice and the first entry's animation zeroed, so it reads 2). A
 * state whose script named only files the install lacks reads 0: the engine
 * kept the state and has nothing to play in it (ledger ANIM-16).
 *
 * The caps are for mods: FHSW's machine holds about 55,000 states, and the
 * table is a single line. */
#define ANIM_STATES_MAX 0x20000u
/* The table's line while it is being made: a fault part way through frees
 * it (anim_line_free), not 64 faults' worth of leaked megabytes. */
static char *g_anim_line;
static void anim_line_free(void)
{
    free(g_anim_line);
    g_anim_line = 0;
}
static void write_anim_states(double t)
{
    if (!T->anim_asm_ptr) return;
    uint32_t sm = read_u32(T->anim_asm_ptr);
    if (sm < 0x1000) return;
    uint32_t vb = read_u32(sm + T->asm_states_off);
    uint32_t ve = read_u32(sm + T->asm_states_off + 4);
    if (vb < 0x1000 || ve < vb || (ve - vb) / 4 > ANIM_STATES_MAX) return;
    uint32_t nstates = (ve - vb) / 4;
    uint32_t header = read_u32(sm + T->asm_names_off);
    uint32_t count = read_u32(sm + T->asm_names_off + 4);
    if (header < 0x1000 || count > ANIM_STATES_MAX) return;
    size_t cap = 512 + (size_t)count * 160;
    char *line = malloc(cap);
    if (!line) return;
    g_anim_line = line;
    size_t n = (size_t)snprintf(line, cap, "{\"k\":\"anim\",\"t\":%.3f,\"states\":[", t);
    int first = 1;
    uint32_t node = read_u32(header + T->node_leftmost_off);
    for (uint32_t steps = 0; node && node != header && steps < count + 16; steps++) {
        uint32_t idx = read_u32(node + T->node_value_off);
        char raw[128], esc[320];
        read_chars(read_u32(node + T->node_key_off), raw, sizeof(raw));
        uint32_t flags = 0;
        int clips = -1;
        if (idx < nstates) {
            uint32_t st = read_u32(vb + idx * 4);
            if (st >= 0x1000) {
                flags = read_u32(st + T->state_flags_off);
                if (T->state_clips_off) {
                    uint32_t cb = read_u32(st + T->state_clips_off);
                    uint32_t ce = read_u32(st + T->state_clips_off + 4);
                    clips = 0;
                    if (cb >= 0x1000 && ce > cb && (ce - cb) % 12 == 0 && (ce - cb) / 12 <= 4)
                        for (uint32_t i = 0; i < (ce - cb) / 12; i++)
                            if (read_u32(cb + i * 12)) clips |= 1 << i;
                }
            }
        }
        json_escape(raw, esc, sizeof(esc));
        if (raw[0] && n + 400 < cap) {
            n += (size_t)snprintf(line + n, cap - n, "%s[%u,\"%s\",%u", first ? "" : ",", idx, esc, flags);
            if (clips >= 0) n += (size_t)snprintf(line + n, cap - n, ",%d", clips);
            /* A state with no clip is a hub: its addRandomTransition names
             * (vector<string> at state_rnd_off, one COW string pointer
             * each; ConsoleClass64::executeObjectMethod 0x0833c490 pushes
             * them, and AnimationState::update 0x08329f00 draws one by
             * rand() % n), as a fifth field. copyState never renames them. */
            if (clips == 0 && T->state_rnd_off && idx < nstates) {
                uint32_t st = read_u32(vb + idx * 4);
                uint32_t rb = read_u32(st + T->state_rnd_off);
                uint32_t re = read_u32(st + T->state_rnd_off + 4);
                if (rb >= 0x1000 && re > rb && (re - rb) % 4 == 0 && (re - rb) / 4 <= 16) {
                    n += (size_t)snprintf(line + n, cap - n, ",[");
                    for (uint32_t i = 0; i < (re - rb) / 4 && n + 400 < cap; i++) {
                        char rn[128], re_esc[320];
                        read_chars(read_u32(rb + i * 4), rn, sizeof(rn));
                        json_escape(rn, re_esc, sizeof(re_esc));
                        n += (size_t)snprintf(line + n, cap - n, "%s\"%s\"", i ? "," : "", re_esc);
                    }
                    n += (size_t)snprintf(line + n, cap - n, "]");
                }
            }
            n += (size_t)snprintf(line + n, cap - n, "]");
        }
        first = 0;
        node = T->tree_successor(node, header);
    }
    snprintf(line + n, cap - n, "]}");
    write_line(line);
    free(line);
    g_anim_line = 0;
}

/* --- kits -------------------------------------------------------------------- */

/* Kit objects a real event named but the root-only pass cannot see (a kit is
 * a child of its soldier until dropped): net ids to emit an `o` record for
 * when the registered map hands us the object. */
#define MAX_KIT_WATCH 256

typedef struct { uint32_t nid; int done; } KitWatch;
static KitWatch g_kit_watch[MAX_KIT_WATCH];
static int g_kit_watch_n;

/* Called from both threads (the sampler's synthesised pickups, the game
 * thread's real events): the write lock orders it against kit_watch_compact. */
static void kit_watch_add(uint32_t nid)
{
    if (!nid) return;
    T->rec_lock();
    int i = 0;
    for (; i < g_kit_watch_n; i++)
        if (g_kit_watch[i].nid == nid) { g_kit_watch[i].done = 0; break; }
    if (i == g_kit_watch_n && g_kit_watch_n < MAX_KIT_WATCH) {
        g_kit_watch[g_kit_watch_n].nid = nid;
        g_kit_watch[g_kit_watch_n].done = 0;
        g_kit_watch_n++;
    }
    T->rec_unlock();
}

/* Drop the kits already emitted (sampler thread, once a sample): the table
 * fills with every spawn of the round otherwise, and late spawns go
 * undressed. */
static void kit_watch_compact(void)
{
    T->rec_lock();
    int w = 0;
    for (int i = 0; i < g_kit_watch_n; i++) {
        if (g_kit_watch[i].done) continue;
        if (w != i) g_kit_watch[w] = g_kit_watch[i];
        w++;
    }
    g_kit_watch_n = w;
    T->rec_unlock();
}

/* 1 while `nid` is watched and its o record is still to write. Sampling
 * side only; it reads the table without the lock. */
static int kit_watch_pending(uint32_t nid)
{
    for (int i = 0; i < g_kit_watch_n; i++)
        if (!g_kit_watch[i].done && g_kit_watch[i].nid == nid) return 1;
    return 0;
}

#endif /* REC_STAGE3 */

static double g_t;   /* the current sample's stamp */

/* --- fast number formatting --------------------------------------------------- */

/* The per-sample entries are numbers, thirty times a second for every moving
 * object; printf's float conversion was most of a sample's cost once the
 * walk was gone. These write what "%u", "%d" and "%.Nf" would, byte for
 * byte (put_f a value outside num_ok as 0: its callers check first). */

/* 1 when all n floats are numbers the file can carry: not NaN or infinite
 * (printf writes those as "nan" and "inf", which is not JSON), and inside
 * what put_f prints. An entry or field with any other value is left out. */
static int num_ok(const float *v, int n)
{
    for (int i = 0; i < n; i++)
        if (!(v[i] >= -1e9f && v[i] <= 1e9f)) return 0;
    return 1;
}

static char *put_u(char *o, uint32_t v)
{
    char tmp[12];
    int n = 0;
    do { tmp[n++] = (char)('0' + v % 10); v /= 10; } while (v);
    while (n) *o++ = tmp[--n];
    return o;
}

static char *put_i(char *o, int32_t v)
{
    if (v < 0) { *o++ = '-'; return put_u(o, (uint32_t)(-(int64_t)v)); }
    return put_u(o, (uint32_t)v);
}

/* "%.<dec>f" (callers pass 1 to 4). Like the other two it returns the end
 * of what it wrote and writes no NUL. */
static char *put_f(char *o, float fv, int dec)
{
    static const int64_t pow10[] = { 1, 10, 100, 1000, 10000, 100000 };
    double v = fv;
    if (!(v == v) || v > 1e9 || v < -1e9) v = 0.0;   /* NaN, inf */
    int neg = v < 0.0 || (v == 0.0 && 1.0 / v < 0.0);
    if (neg) v = -v;
    /* A float times 10^dec (dec <= 4) is exact in a double, so a tie is
     * exactly .5 and rounds to even, as printf does. */
    double x = v * (double)pow10[dec];
    int64_t scaled = (int64_t)x;
    double frac = x - (double)scaled;
    if (frac > 0.5 || (frac == 0.5 && (scaled & 1))) scaled++;
    int64_t ip = scaled / pow10[dec], fp = scaled % pow10[dec];
    if (neg) *o++ = '-';
    o = put_u(o, (uint32_t)ip);
    if (dec) {
        *o++ = '.';
        for (int k = dec - 1; k >= 0; k--) { o[k] = (char)('0' + fp % 10); fp /= 10; }
        o += dec;
    }
    return o;
}

/* --- batched records ---------------------------------------------------------- */

/* One line per kind per sample, the client recorder's shape:
 * {"k":"s","t":..,"o":[[...],[...]]}. A kind's entries flush at the end of
 * the sample, or early once the line passes ACC_FLUSH bytes. */
#define ACC_FLUSH (48 * 1024)

typedef struct { const char *k, *arr; char *p; size_t n, cap; } Acc;

static Acc g_acc_s = { "s", "o", 0, 0, 0 };
static Acc g_acc_a = { "a", "a", 0, 0, 0 };
#if REC_STAGE3
static Acc g_acc_j = { "j", "o", 0, 0, 0 };
static Acc g_acc_g = { "g", "o", 0, 0, 0 };
static Acc g_acc_st = { "st", "o", 0, 0, 0 };
static Acc g_acc_p = { "p", "p", 0, 0, 0 };
static Acc g_acc_lod = { "lod", "o", 0, 0, 0 };
static Acc g_acc_ps = { "ps", "ps", 0, 0, 0 };
static Acc g_acc_bai = { "bai", "o", 0, 0, 0 };
static Acc g_acc_pj = { "pj", "o", 0, 0, 0 };
static Acc g_acc_am = { "am", "o", 0, 0, 0 };
static Acc g_acc_kh = { "kh", "o", 0, 0, 0 };
#endif

/* Write the kind's pending entries as one line stamped g_t. */
static void acc_flush(Acc *a)
{
    if (!a->n) return;
    size_t cap = a->n + 96;
    char *line = malloc(cap);
    if (line) {
        int head = snprintf(line, cap, "{\"k\":\"%s\",\"t\":%.3f,\"%s\":[", a->k, g_t, a->arr);
        memcpy(line + head, a->p, a->n);
        memcpy(line + head + a->n, "]}", 3);
        write_line(line);
        free(line);
    }
    a->n = 0;
}

/* Add one entry (a JSON array) to the kind's line for this sample. Lost if
 * the buffer cannot grow. */
static void acc_add(Acc *a, const char *entry)
{
    size_t len = strlen(entry);
    if (a->n + len + 2 > a->cap) {
        size_t cap = a->cap ? a->cap * 2 : 4096;
        while (cap < a->n + len + 2) cap *= 2;
        char *p = realloc(a->p, cap);
        if (!p) return;
        a->p = p;
        a->cap = cap;
    }
    if (a->n) a->p[a->n++] = ',';
    memcpy(a->p + a->n, entry, len);
    a->n += len;
    if (a->n > ACC_FLUSH) acc_flush(a);
}

static void acc_flush_all(void)
{
    acc_flush(&g_acc_s);
    acc_flush(&g_acc_a);
#if REC_STAGE3
    acc_flush(&g_acc_j);
    acc_flush(&g_acc_g);
    acc_flush(&g_acc_st);
    acc_flush(&g_acc_p);
    acc_flush(&g_acc_lod);
    acc_flush(&g_acc_ps);
    acc_flush(&g_acc_bai);
    acc_flush(&g_acc_pj);
    acc_flush(&g_acc_am);
    acc_flush(&g_acc_kh);
#endif
}
static void sample_object(uint32_t key, uint32_t obj);
#if REC_STAGE3
static uint32_t g_score_manager;   /* ScoreManager found by vtable (sample_tickets) */
#endif

/* The d record of a tracked object that is gone from the world. */
static void write_gone(const Tracked *tr)
{
    char line[128];
    snprintf(line, sizeof(line), "{\"k\":\"d\",\"t\":%.3f,\"id\":%u}", g_t, tr->nid);
    write_line(line);
}

/* Net id `id` is about to be given an o record for the object under `key`.
 * If the tracker holds another object on that id which this sample has not
 * seen, that one is gone and the server has handed its id on: its d is
 * written now, ahead of the o. Left to the vanish pass it would follow the
 * o, and the viewer ends the life that holds the id when it reads a d. */
static void nid_taken(uint32_t id, uint32_t key)
{
    if (!g_nid_key || id > 0xffff) return;
    uint32_t old = g_nid_key[id];
    g_nid_key[id] = key;
    if (old == key) return;
    int oi = hash_find(old, hash_of(old));
    if (oi < 0) return;
    Tracked *tr = &g_tracked[oi];
    if (tr->nid != id || tr->gen == g_gen || tr->gone) return;
    write_gone(tr);
    tr->gone = 1;
}

/* One s entry, [id, x, y, z, qx, qy, qz, qw]. 0 and nothing added when a
 * value is not a number. */
static int add_pose(uint32_t id, const Mat4 *m, const float *q)
{
    if (!num_ok(m->p, 3) || !num_ok(q, 4)) return 0;
    char entry[160], *e = entry;
    *e++ = '['; e = put_u(e, id);
    for (int k = 0; k < 3; k++) { *e++ = ','; e = put_f(e, m->p[k], 2); }
    for (int k = 0; k < 4; k++) { *e++ = ','; e = put_f(e, q[k], 3); }
    *e++ = ']'; *e = 0;
    acc_add(&g_acc_s, entry);
    return 1;
}

#if REC_STAGE3
/* One a entry, [id, hit points, last hit by]. 0 and nothing added when the
 * hit points are not a number. */
static int add_armor(uint32_t id, const ArmorFields *armor)
{
    if (!num_ok(&armor->hitPoints, 1)) return 0;
    char entry[96];
    snprintf(entry, sizeof(entry), "[%u,%.1f,%d]", id, armor->hitPoints, armor->lastHitPlayer);
    acc_add(&g_acc_a, entry);
    return 1;
}
#endif

#if REC_STAGE3

/* The watched kit object, emitted as its own o record even while DISABLED
 * (a carried kit is disabled until dropped): the viewer needs its template
 * to dress the soldier. */
static void kit_watch_emit(uint32_t obj, uint32_t nid, uint32_t key)
{
    for (int i = 0; i < g_kit_watch_n; i++) {
        if (g_kit_watch[i].done || g_kit_watch[i].nid != nid) continue;
        uint32_t tmpl = read_u32(obj + T->obj_tmpl_off);
        char name[128];
        tmpl_name_json(tmpl, name, sizeof(name));
        uint32_t tid = tmpl > T->min_tmpl_addr ? read_u32(tmpl + T->tmpl_id_off) : 0;
        Mat4 m;
        float q[4] = {0, 0, 0, 1};
        float px = 0, py = 0, pz = 0;
        if (rd(&m, sizeof(m), obj + T->obj_mat_off)) {
            to_quat(&m, q);
            /* A transform that is not numbers is written as one not read. */
            if (num_ok(m.p, 3) && num_ok(q, 4)) { px = m.p[0]; py = m.p[1]; pz = m.p[2]; }
            else { q[0] = q[1] = q[2] = 0.0f; q[3] = 1.0f; }
        }
        nid_taken(nid, key);
        char line[512];
        snprintf(line, sizeof(line),
            "{\"k\":\"o\",\"t\":%.3f,\"id\":%u,\"gid\":%u,\"tmpl\":\"%s\",\"tid\":%u"
            ",\"pos\":[%.2f,%.2f,%.2f],\"rot\":[%.3f,%.3f,%.3f,%.3f]}",
            g_t, nid, key, name, tid, px, py, pz, q[0], q[1], q[2], q[3]);
        write_line(line);
        g_kit_watch[i].done = 1;
        return;
    }
}

/* --- players --------------------------------------------------------------- */

#define MAX_PLAYERS 64

typedef struct {
    int pid;
    uint32_t soldier_nid;
    uint32_t kit_nid;
    int team;
    int missing;   /* consecutive complete roster walks without him */
    char name[64]; /* raw, as the server holds it */
    /* the last p entry written: [pid, team, vehicle, root, seat, triggers] */
    int p_written;
    uint32_t p_vehicle, p_root;
    int p_seat, p_trig, p_team;
    int lod;       /* the last AI LOD written; -2 none yet */
    /* the last ps entry written: score, kills, deaths, ping, gold, silver, bronze */
    int ps_written;
    int32_t ps[7];
    uint32_t bai_beh, bai_target;   /* the last bai record's behaviour vptr and change target */
    int bai_written;
    uint32_t bf, name_ptr;   /* the BFPlayer and its name string, when name was read */
    int flag;                /* the carrier byte last written (flagHolder), 0 at first sight */
} Plyr;

/* Complete roster walks a player may be absent from before he is written as
 * gone: one missed walk can be a list rebuilt under the reader. */
#define PLAYER_GONE_WALKS 3

static Plyr *g_players;
static int g_players_n;

/* The last control object and the last kit written for each player id, by
 * either path: the sampler makes these two events itself (a round with no
 * client has no event stream for them), and with a client connected the
 * server sends the real ones a tick or so apart. A repeat of what the file
 * already says for that player is dropped, whichever came first. */
static uint32_t g_last_control[256], g_last_kit[256];

/* 1 when `table` already has `nid` for `pid`: the caller drops the repeat.
 * Otherwise it notes nid and returns 0. A pid outside 0..255 or a zero nid
 * is never a repeat. */
static int already_said(uint32_t *table, int pid, uint32_t nid)
{
    if (pid < 0 || pid > 255 || !nid) return 0;
    if (table[pid] == nid) return 1;
    table[pid] = nid;
    return 0;
}

/* What was said holds for one player and one object. The server hands a
 * leaver's pid to the next to join and a destroyed object's net id to the
 * next made, and the next kit on that id, or the next player's first
 * object, is not a repeat. g_said_who is whose entries a pid's are: a hash
 * of his name, 0 for nobody's. */
static uint32_t g_said_who[256];

/* A name's first 31 bytes, hashed (FNV-1a), never 0: a createPlayer event
 * carries no more of it than that. */
static uint32_t name_hash(const char *name)
{
    uint32_t h = 2166136261u;
    for (int i = 0; i < 31 && name[i]; i++) h = (h ^ (uint8_t)name[i]) * 16777619u;
    return h ? h : 1;
}

/* A createPlayer, the server's or the roster walk's: another name on the
 * pid than its entries are for is another player, and they go. The same
 * name is the same player again (the walk meeting one an event introduced,
 * or a later join's database), and what was said for him stays said. */
static void said_player_begins(int pid, const char *name)
{
    if (pid < 0 || pid > 255) return;
    uint32_t who = name_hash(name);
    if (g_said_who[pid] == who) return;
    g_said_who[pid] = who;
    g_last_control[pid] = g_last_kit[pid] = 0;
}

/* A destroyPlayer. The roster walk names who it found gone, and when the
 * pid's entries are already another player's (his events came first) they
 * are left; the server's event names nobody (NULL) and ends whoever it is. */
static void said_player_ends(int pid, const char *name)
{
    if (pid < 0 || pid > 255) return;
    if (name && g_said_who[pid] != name_hash(name)) return;
    g_said_who[pid] = 0;
    g_last_control[pid] = g_last_kit[pid] = 0;
}

/* A destroyObject: no player's kit or controlled object is that net id any
 * more. */
static void said_object_ends(uint32_t nid)
{
    if (!nid) return;
    for (int pid = 0; pid < 256; pid++) {
        if (g_last_control[pid] == nid) g_last_control[pid] = 0;
        if (g_last_kit[pid] == nid) g_last_kit[pid] = 0;
    }
}

/* --- chat -------------------------------------------------------------------- */

/* A line is 63 characters at most: StringManager::addStringMsg 0x0815d280
 * and GameServer::say 0x08139cb0 cut it there. */
#define CHAT_MAX 64

/* Who is on each player id, for the chat box's line: the roster walk keeps
 * it and the chat paths read it, both with the write lock held (they are
 * two threads in thread mode). */
static struct { char name[64]; int team; } g_who[256];

typedef struct {
    int state;           /* 0 free, 1 in progress, 2 whole (kept to know its copies) */
    int pid, team_only;
    unsigned total, n;   /* the line's length, and how much of it has come */
    double at;           /* when its last piece came */
    uint8_t last[26];    /* that piece */
    char text[CHAT_MAX];
} ChatLine;

/* The lines in progress when chat is put together from its pieces
 * (chat_piece_locked). */
#define CHAT_SENDERS 16
static ChatLine g_chat_lines[CHAT_SENDERS];

/* Who is on `pid` from now: name NULL for nobody (he left), which also
 * drops a line of his that is still in pieces. */
static void who_set(int pid, const char *name, int team)
{
    if (pid < 0 || pid > 255) return;
    T->rec_lock();
    snprintf(g_who[pid].name, sizeof(g_who[pid].name), "%s", name ? name : "");
    g_who[pid].team = name ? team : 0;
    if (!name)
        for (int i = 0; i < CHAT_SENDERS; i++)
            if (g_chat_lines[i].pid == pid) g_chat_lines[i].state = 0;
    T->rec_unlock();
}

/* One chat line, the client recorder's record (bf42plus replay_onChat):
 *   {"k":"chat","t":12.345,"pid":5,"team":1,"text":"Name: the line"}
 * The client takes it from its chat box, so `text` is the line as shown:
 * "Name: line" to everyone, "Name [axis]: line" or "Name [allies]: line" on
 * the sender's side's channel, and the line alone for the server's own
 * (pid -1, team 0). `team` is the sender's side. A sender the roster walk
 * has not met is written without the name; the viewer then names him from
 * the pid. With the write lock held, and from whatever thread the server
 * handles chat on: no chat line is made inside a sample, so it goes to the
 * queue directly. Nothing with no file open: a line said between rounds is
 * not held for the next. */
static void write_chat_locked(int pid, int team_only, const char *text, double t)
{
    if (!file_is_open()) return;
    int team = pid >= 0 ? g_who[pid].team : 0;
    char raw[64 + 12 + CHAT_MAX], esc[6 * sizeof(raw)], line[sizeof(esc) + 96];
    if (pid >= 0 && g_who[pid].name[0])
        snprintf(raw, sizeof(raw), "%s%s: %s", g_who[pid].name,
                 !team_only ? "" : team == 1 ? " [axis]" : team == 2 ? " [allies]" : "", text);
    else
        snprintf(raw, sizeof(raw), "%s", text);
    json_escape(raw, esc, sizeof(esc));
    snprintf(line, sizeof(line), "{\"k\":\"chat\",\"t\":%.3f,\"pid\":%d,\"team\":%d,\"text\":\"%s\"}",
             t, pid, team, esc);
    queue_line_locked(line);
}

/* Chat from its pieces: all there is where the server's chat handler is not
 * hooked (recorder_chat_message). The handler queues a line on each
 * receiving connection, and each connection sends it 15 characters at a
 * time, a piece every 0.5 s and one line after another
 * (StringManager::updateSendStream 0x0815d3c0, from
 * ClientConnection::transmitMsgs). So the event hook is given every piece
 * once per receiver, and none of a line nobody else is sent: the sender is
 * not sent his own, and a lone player's lines never get here.
 *
 * `p` is a ChatFragmentEvent's payload (emit_event_json names its fields),
 * its text zeroed past the piece (on_event). One line in progress a
 * sender. The other receivers' copies made in the same frame are dropped by
 * the fan-out check before this, and one up to CHAT_COPY_S later is dropped
 * here; receivers further out of step than that mix their pieces, and the
 * line is dropped when it overruns its length (a receiver a whole line
 * behind has it written again: nothing here says whose a piece is). A
 * line that stops is replaced by its sender's next, dropped when he leaves
 * (who_set), and its slot taken after CHAT_STALE_S or when all are in use
 * and it is the oldest. With the write lock held. */
#define CHAT_COPY_S 0.4
#define CHAT_STALE_S 30.0

static void chat_piece_locked(const uint8_t *p, double now, double t)
{
    int32_t sender;
    memcpy(&sender, p + 4, 4);
    /* No sender is sent with the server's own lines (byte 1), whatever the
     * field holds: GameServer::sayClient 0x08139ff0 puts the receiver there. */
    int pid = !p[1] && sender >= 0 && sender <= 255 ? sender : -1;
    unsigned n = p[9] > 15 ? 15 : p[9];
    ChatLine *line = 0, *spare = &g_chat_lines[0];
    for (int i = 0; i < CHAT_SENDERS; i++) {
        ChatLine *c = &g_chat_lines[i];
        if (c->state && now - c->at > (c->state == 2 ? CHAT_COPY_S : CHAT_STALE_S)) c->state = 0;
        if (c->state && c->pid == pid) line = c;
        /* The slot a new line takes: a free one, else the one idle longest. */
        if (spare->state && (!c->state || c->at < spare->at)) spare = c;
    }
    if (line && now - line->at < CHAT_COPY_S && !memcmp(line->last, p, sizeof(line->last)))
        return;   /* another receiver's copy of the piece just taken */
    if (p[0]) {   /* a first piece: the sender's line starts here */
        if (!line) line = spare;
        line->state = 1;
        line->pid = pid;
        line->team_only = p[2];
        line->total = p[8] < CHAT_MAX ? p[8] : CHAT_MAX - 1;
        line->n = 0;
    } else if (!line || line->state != 1) {
        return;   /* the rest of a line whose start was not kept */
    }
    line->at = now;
    memcpy(line->last, p, sizeof(line->last));
    if (line->n + n > line->total) { line->state = 0; return; }   /* not this line's piece */
    memcpy(line->text + line->n, p + 10, n);
    line->n += n;
    if (line->n < line->total) return;
    line->text[line->n] = 0;
    line->state = 2;
    if (line->n) write_chat_locked(pid, pid >= 0 && line->team_only, line->text, t);
}
static int g_level_written;
enum ModSource { MOD_UNKNOWN, MOD_CAMPAIGN, MOD_ACTIVE };
static enum ModSource g_mod_source;
static double g_next_mod_check;

/* --- tickets ------------------------------------------------------------------ */

/* ScoreManager: the global `dice::ref2::world::scoreManager` 0x0871bb58
 * (getTeamScore 0x081616c0 = this + 0x10 + team*0x50; the live count at
 * TeamScore+0x48, TeamScore::setTickets 0x081610a0). */
static int g_tickets[2] = { -1, -1 };

/* ScoreManager instance, found in the registered map by vtable
 * (vtable for dice::ref2::world::ScoreManager 0x0871c000 + 8). */
static uint32_t g_score_manager = 0;

/* The ScoreManager, or 0. The global may hold the manager or a pointer to
 * it; either is accepted, by its vtable. Any thread (read_u32). */
static uint32_t score_manager(void)
{
    uint32_t at = read_u32(T->score_manager_ptr);
    if (at >= 0x1000 && read_u32(at) == T->vt_score_manager) return at;
    if (read_u32(T->score_manager_ptr) == T->vt_score_manager) return T->score_manager_ptr;
    return 0;
}

/* The last scoreTable written this file (g_points_written 0: none yet). */
static int32_t g_points[8];
static int g_points_written;

/* The round's points as ScoreManager::scoreEvent 0x081617c0 pays them, its
 * eight getters (getDeath 0x08163840 .. getObjectiveTK 0x08163920): once a
 * file, and again when one changes (a console command). The viewer scores
 * its board with them in place of its defaults: mods and servers set their
 * own (ScoreManagerSettings.con). */
static void sample_points(uint32_t mgr, double t)
{
    if (!T->sm_points_off) return;
    int32_t v[8];
    for (int i = 0; i < 8; i++) v[i] = (int32_t)read_u32(mgr + T->sm_points_off + 4u * (uint32_t)i);
    if (g_points_written && !memcmp(v, g_points, sizeof(v))) return;
    memcpy(g_points, v, sizeof(v));
    g_points_written = 1;
    char line[320];
    snprintf(line, sizeof(line),
        "{\"k\":\"e\",\"t\":%.3f,\"e\":\"scoreTable\",\"kill\":%d,\"death\":%d,\"tk\":%d"
        ",\"capture\":%d,\"attack\":%d,\"defence\":%d,\"objective\":%d,\"objectiveTk\":%d}",
        t, v[1], v[0], v[2], v[3], v[4], v[5], v[6], v[7]);
    write_line(line);
}

/* A tk line when either side's tickets changed: "v" is [team 1, team 2]. */
static void sample_tickets(double t)
{
    uint32_t at = read_u32(T->score_manager_ptr);
    uint32_t mgr = score_manager();
    if (!mgr) {
        static int sm_dumped;
        if (g_debug && !sm_dumped++) {
            fprintf(stderr, "recorder dbg: scoremgr %08x vtbl %08x (expect %08x)\n",
                    at, at >= 0x1000 ? read_u32(at) : 0, T->vt_score_manager);
            /* walk the team array anyway: which offsets hold live tickets */
            if (at >= 0x1000) {
                fprintf(stderr, "recorder dbg: sm dwords:");
                for (int w = 0; w < 0xb0; w += 4)
                    fprintf(stderr, " +%x=%08x", w, read_u32(at + w));
                fprintf(stderr, "\n");
            }
        }
        return;
    }
    sample_points(mgr, t);
    /* The two sides are teams 1 and 2; getTeamScore(team) is base + team *
     * stride. */
    int t1 = (int)read_u32(mgr + T->score_base_off + 1 * T->score_stride_off + T->score_tickets_off);
    int t2 = (int)read_u32(mgr + T->score_base_off + 2 * T->score_stride_off + T->score_tickets_off);
    if (t1 == g_tickets[0] && t2 == g_tickets[1]) return;
    g_tickets[0] = t1;
    g_tickets[1] = t2;
    char line[160];
    snprintf(line, sizeof(line), "{\"k\":\"tk\",\"t\":%.3f,\"v\":[%d,%d]}", t, t1, t2);
    write_line(line);
}

#endif /* REC_STAGE3 */

/* --- sampling: one registered object ------------------------------------------ */

/* One registered object: `key` is its key in the registered-objects map
 * (its gid, obj+0x48). */
static void sample_object(uint32_t key, uint32_t obj)
{
    if (!obj || obj < T->min_addr) return;

    uint32_t flags = read_u32(obj + T->obj_flags_off);
    if (flags & FLAG_DISABLED) return;

    uint32_t nid = T->net_id_of(obj);
    /* The record's id: the networkable's id, or -- for a target without a
     * net-id read (w32ded stage 1) -- the registered map's key, which is the
     * object's own gid. */
    uint32_t id = nid ? nid : key;

    /* Root pass: transforms and armor. */
    int is_root = (flags & FLAG_ROOT) != 0;
    if (is_root) {
#if REC_STAGE3
        /* The replicated ScoreManager registers as a world object: found by
         * vtable, the tickets read off it (sample_tickets). */
        uint32_t vptr = read_u32(obj);
        if (vptr == T->vt_score_manager) g_score_manager = obj;   /* legacy find path */
#endif
        if (!id) return;
        Mat4 m;
        if (!rd(&m, sizeof(m), obj + T->obj_mat_off)) return;

        float q[4];
        to_quat(&m, q);

        int ti = hash_find(key, hash_of(key));
        if (ti < 0) {
            if (g_tracked_n >= MAX_TRACKED) return;
            /* First sight: the template's name (a string read the target
             * may make through a system call) only here, not every sample. */
            uint32_t tmpl = read_u32(obj + T->obj_tmpl_off);
            char name[128];
            tmpl_name_json(tmpl, name, sizeof(name));
            uint32_t tid = tmpl > T->min_tmpl_addr ? read_u32(tmpl + T->tmpl_id_off) : 0;
#if REC_STAGE3
            uint32_t gid = key;   /* the registered map's key: obj+0x48 (registerObject 0x0819b4a0) */
#else
            uint32_t gid = read_u32(obj + T->obj_id_off);
#endif
            ti = g_tracked_n++;
            g_tracked[ti].key = key;
            g_tracked[ti].nid = id;
            hash_insert(key, ti, hash_of(key));
            Tracked *tr = &g_tracked[ti];
            tr->x = m.p[0]; tr->y = m.p[1]; tr->z = m.p[2];
            tr->qx = q[0]; tr->qy = q[1]; tr->qz = q[2]; tr->qw = q[3];
            tr->gen = g_gen;
            tr->gone = 0;
            /* The id's last holder, if it went since the last sample: its d
             * before this o. */
            nid_taken(id, key);
#if REC_STAGE3
            tr->armor_ptr = find_armor(obj);
            ArmorFields armor;
            int has_armor = read_armor_at(tr->armor_ptr, &armor);
            /* First seen: the o record the viewer's lifeFor needs. Max hit
             * points and the critical-damage threshold ride on it (the
             * burning and destruction thresholds), when they are numbers. */
            if (has_armor && num_ok(&armor.maxHitPoints, 1) && num_ok(&armor.criticalDamage, 1)) {
                char line[512];
                snprintf(line, sizeof(line),
                    "{\"k\":\"o\",\"t\":%.3f,\"id\":%u,\"gid\":%u,\"tmpl\":\"%s\",\"tid\":%u"
                    ",\"maxhp\":%.1f,\"crit\":%.1f}",
                    g_t, id, gid, name, tid, armor.maxHitPoints, armor.criticalDamage);
                write_line(line);
            } else
#endif
            {
                char line[512];
                snprintf(line, sizeof(line),
                    "{\"k\":\"o\",\"t\":%.3f,\"id\":%u,\"gid\":%u,\"tmpl\":\"%s\",\"tid\":%u}",
                    g_t, id, gid, name, tid);
                write_line(line);
            }
            /* And where it is and what it has left, as the client recorder
             * writes after every o: an object that never moves or is never
             * hit has no other s or a. A pose that is not a number stays
             * unwritten until it is one (the moved test below sees the
             * tracker's copy as changed). */
            add_pose(id, &m, q);
#if REC_STAGE3
            tr->has_armor = has_armor && add_armor(id, &armor);
            tr->hp = armor.hitPoints;
            tr->last_hit = has_armor ? armor.lastHitPlayer : -1;
#endif
            return;
        }

        Tracked *tr = &g_tracked[ti];
        tr->gen = g_gen;
#if REC_STAGE3
        ArmorFields armor_now;
        int has_armor = read_armor_at(tr->armor_ptr, &armor_now);
#endif
        /* Moved: a centimetre, or any one quaternion component by 0.008: a
         * turn of 0.9 degrees where it falls on one component (a yaw from
         * yaw 0), 1.8 where it is spread over all four. Each component on
         * its own: summed with their signs a turn's changes cancel (yaw 90
         * to 102 sums to 0.0077). The comparisons are this way round so
         * that a tracker value that is not a number reads as moved. */
        float dx = tr->x - m.p[0], dy = tr->y - m.p[1], dz = tr->z - m.p[2];
        int moved = !(dx * dx + dy * dy + dz * dz < 1e-4f)
            || !(fabsf(tr->qx - q[0]) < 0.008f && fabsf(tr->qy - q[1]) < 0.008f
                 && fabsf(tr->qz - q[2]) < 0.008f && fabsf(tr->qw - q[3]) < 0.008f);
#if REC_STAGE3
        int hp_changed = has_armor && (!tr->has_armor
            || fabsf(armor_now.hitPoints - tr->hp) > 0.05f
            || armor_now.lastHitPlayer != tr->last_hit);
#endif
        if (moved && add_pose(id, &m, q)) {
            tr->x = m.p[0]; tr->y = m.p[1]; tr->z = m.p[2];
            tr->qx = q[0]; tr->qy = q[1]; tr->qz = q[2]; tr->qw = q[3];
        }
        /* Hit points change on every hit, and fall steadily on their own once
         * below the critical threshold (burning): the smoke, fire and
         * destruction timeline, and the damage events the viewer feeds. */
#if REC_STAGE3
        if (hp_changed && add_armor(id, &armor_now)) {
            tr->has_armor = 1;
            tr->hp = armor_now.hitPoints;
            tr->last_hit = armor_now.lastHitPlayer;
        }
#endif
        return;
    }

#if REC_STAGE3
    /* Non-root pass 1: a watched kit (needs its net id). The walk emits
     * pending kits before it gets here; this catches one armed meanwhile. */
    if (nid && kit_watch_pending(nid)) kit_watch_emit(obj, nid, key);

    /* Non-root pass 2: moving parts and engines under a root. A child's
     * networkable carries no id (getID() 0 for every child), so the pass
     * does not need one -- the gate above only applied to the kit watch. */
    uint32_t vptr = read_u32(obj);
    int is_rot = vptr == T->vt_rot_bundle;
    int is_engine = vptr == T->vt_engine;
    if (!is_rot && !is_engine) return;

    uintptr_t root = root_of(obj);
    if (root < 0x1000 || root == obj) return;
    uint32_t root_nid = T->net_id_of(root);
    if (!root_nid) return;

    Mat4 top, part;
    const Mat4 *top_m, *part_m;
    if (!rd(&top, sizeof(top), root + T->obj_mat_off)) return;
    if (!rd(&part, sizeof(part), obj + T->obj_mat_off)) return;
    top_m = &top;
    part_m = &part;

    uint32_t tmpl = read_u32(obj + T->obj_tmpl_off);
    int first = 0;
    Part *pt = part_of(obj, root_nid, tmpl, g_gen, &first);
    if (!pt) return;

    if (is_rot) {
        /* The part's rotation relative to its root: the turret's traverse,
         * the gun's elevation, the propeller's spin. */
        float qr[4], qtop[4], qpart[4], qc[4];
        to_quat(top_m, qtop);
        to_quat(part_m, qpart);
        quat_conj(qc, qtop);
        quat_mul(qr, qc, qpart);

        if (first) {
            /* Named on first sight, with where it sits on its root: the
             * viewer finds the part in the root's model by template name,
             * and among same-named parts (a ship's AA guns) by place. */
            char name[128];
            tmpl_name_json(tmpl, name, sizeof(name));
            float at[3];
            local_pos(top_m, part_m->p, at);
            char line[512];
            if (num_ok(at, 3))
                snprintf(line, sizeof(line),
                    "{\"k\":\"jn\",\"t\":%.3f,\"o\":[[%u,%d,\"%s\",%.2f,%.2f,%.2f]]}",
                    g_t, root_nid, pt->id, name, at[0], at[1], at[2]);
            else   /* named without its place, which the viewer does without */
                snprintf(line, sizeof(line),
                    "{\"k\":\"jn\",\"t\":%.3f,\"o\":[[%u,%d,\"%s\"]]}",
                    g_t, root_nid, pt->id, name);
            write_line(line);
        }
        if (!num_ok(qr, 4)) return;
        if (!first && pt->has_j && fabsf(pt->qx - qr[0]) < 0.002f && fabsf(pt->qy - qr[1]) < 0.002f
            && fabsf(pt->qz - qr[2]) < 0.002f && fabsf(pt->qw - qr[3]) < 0.002f) {
            return;
        }
        pt->has_j = 1;
        pt->qx = qr[0]; pt->qy = qr[1]; pt->qz = qr[2]; pt->qw = qr[3];
        char entry[128], *e = entry;
        *e++ = '['; e = put_u(e, root_nid); *e++ = ','; e = put_i(e, pt->id);
        for (int k = 0; k < 4; k++) { *e++ = ','; e = put_f(e, qr[k], 4); }
        *e++ = ']'; *e = 0;
        acc_add(&g_acc_j, entry);
        return;
    }

    /* Engine: PhysicsEngine at eng_pe_off (the physicsNode field; verified
     * against the vptr), revs at pe_revs_off (PhysicsEngine::updatePhysics
     * 0x0824cbb0 reads and writes it), gear at pe_gear_off (PhysicsEngine
     * ctor sets 1). The running/disabled flags and throttle are verified
     * server-side: running Engine+0x142 (TemplateMessage 4 sets, 5 clears),
     * disabled +0x143 (0x14/0x15 on critical damage, 0x13 repair clears),
     * throttle +0x124 (handlePlayerInput gates all input on the word == 1;
     * handleUpdate forces revs 0 when running == 0). */
    uint32_t pe = read_u32(obj + T->eng_pe_off);
    /* vt_phys_engine == 0: the target has no verified vtable yet (w32ded's
     * comes from the live census) -- trust the pe pointer alone. */
    if (pe < 0x1000 || (T->vt_phys_engine && read_u32(pe) != T->vt_phys_engine)) return;
    float revs;
    if (!rd(&revs, 4, pe + T->pe_revs_off)) return;
    int32_t gear = (int32_t)read_u32(pe + T->pe_gear_off);
    uint8_t flags2[2] = { 0, 0 };
    rd(flags2, 2, obj + T->eng_flags_off);
    float throttle = 0.0f;
    rd(&throttle, 4, obj + T->eng_throttle_off);
    int eflags = (flags2[0] ? 1 : 0) | (flags2[1] ? 2 : 0);

    if (!num_ok(&revs, 1) || !num_ok(&throttle, 1)) return;
    if (pt->has_g && fabsf(pt->revs - revs) < 0.01f && pt->gear == gear
        && fabsf(pt->throttle - throttle) < 0.01f && pt->eflags == eflags)
        return;
    pt->has_g = 1;
    pt->revs = revs;
    pt->gear = gear;
    pt->throttle = throttle;
    pt->eflags = eflags;
    char entry[128], *e = entry;
    *e++ = '['; e = put_u(e, root_nid);
    *e++ = ','; e = put_f(e, revs, 3); *e++ = ','; e = put_f(e, throttle, 3);
    *e++ = ','; e = put_i(e, eflags); *e++ = ','; e = put_i(e, gear); *e++ = ','; e = put_i(e, pt->id);
    *e++ = ']'; *e = 0;
    acc_add(&g_acc_g, entry);

    if (g_debug) {
        static int dumped = 0;
        if (!dumped) {
            dumped = 1;
            fprintf(stderr, "recorder dbg: engine obj %08x dwords 0x100-0x1c0:", (unsigned)obj);
            for (int w = 0x100; w < 0x1c0; w += 4)
                fprintf(stderr, " +%x=%08x", w, read_u32(obj + w));
            fprintf(stderr, "\n");
        }
    }
#endif /* REC_STAGE3 */
}

#if REC_STAGE3

static int is_fire_arms(uint32_t vptr);

/* The most often a held pack's swinging count is written (sample_soldier). */
#define AM_GAP_S 0.5

/* The magazines of the weapon in a soldier's hands, by reads alone (sweep
 * entry 11): what the HUD's FireArms::getAmmoInActiveMag 0x0828cbe0 and
 * getTotalAmmo 0x0828cb60 read through FireArms::mags 0x0828ca40.
 *   - the held item: BFSoldier::getItem 0x08278b30 takes the id at index
 *     `item` of the vector at sol_items_off (an index under 1 or an id of -1
 *     is no item), and getWeaponFromId 0x0827d080 the weapon of the vector
 *     at sol_weapons_off whose registry key (obj_id_off) is that id;
 *   - mags(): while the template's setWeaponLink (fat_link_off) is not -1,
 *     the FireArms at fa_link_off, which mags() itself fills on first use
 *     (an empty link here: no record); then the vector<int> at fa_mags_off
 *     of the last, one count a magazine, the loaded one first
 *     (ReloadFinished 0x08289e70 drops the first, or moves a part-spent one
 *     to the back);
 *   - the held weapon's own numOfMag (fat_mags_off, FA-12) of -1, or a
 *     loaded count of -1, is getTotalAmmo's -1: unlimited.
 * Out: the loaded magazine, the rounds in the rest (-1 unlimited) and how
 * many the rest are (-1 unlimited). 0 when there is no FireArms in his
 * hands or a read fails. */
static int held_ammo(uint32_t obj, int item, int32_t *mag, int32_t *reserve, int32_t *spares)
{
    if (!T->fa_mags_off || item < 1 || item > 64) return 0;
    uint32_t ib = read_u32(obj + T->sol_items_off), ie = read_u32(obj + T->sol_items_off + 4);
    if (ib < 0x1000 || ie < ib || (ie - ib) / 4 > 64 || (uint32_t)item >= (ie - ib) / 4) return 0;
    uint32_t id = read_u32(ib + 4u * (uint32_t)item);
    if (id == 0xffffffffu) return 0;
    uint32_t wb = read_u32(obj + T->sol_weapons_off), we = read_u32(obj + T->sol_weapons_off + 4);
    if (wb < 0x1000 || we < wb || (we - wb) / 4 > 64) return 0;
    uint32_t fa = 0;
    for (uint32_t w = wb; w < we; w += 4) {
        uint32_t o = read_u32(w);
        if (o >= 0x1000 && read_u32(o + T->obj_id_off) == id) { fa = o; break; }
    }
    if (!fa || !is_fire_arms(read_u32(fa))) return 0;
    uint32_t tmpl = read_u32(fa + T->obj_tmpl_off);
    if (tmpl < 0x1000) return 0;
    int32_t nummag = (int32_t)read_u32(tmpl + T->fat_mags_off);
    uint32_t owner = fa;
    for (int hop = 0;; hop++) {
        uint32_t ot = read_u32(owner + T->obj_tmpl_off);
        if (ot < 0x1000) return 0;
        if ((int32_t)read_u32(ot + T->fat_link_off) == -1) break;
        if (hop >= 4) return 0;
        uint32_t next = read_u32(owner + T->fa_link_off);
        if (next < 0x1000 || !is_fire_arms(read_u32(next))) return 0;
        owner = next;
    }
    uint32_t vb = read_u32(owner + T->fa_mags_off), ve = read_u32(owner + T->fa_mags_off + 4);
    /* An empty SGI vector is two nulls: no magazines at all. */
    if ((vb < 0x1000 && !(vb == 0 && ve == 0)) || ve < vb || (ve - vb) / 4 > 256) return 0;
    uint32_t n = (ve - vb) / 4;
    int32_t first = n ? (int32_t)read_u32(vb) : 0;
    *mag = first;
    if (nummag == -1 || first == -1) {
        *reserve = -1;
        *spares = -1;
        return 1;
    }
    int32_t sum = 0;
    for (uint32_t i = 1; i < n; i++) sum += (int32_t)read_u32(vb + 4 * i);
    *reserve = sum;
    *spares = n ? (int32_t)n - 1 : 0;
    return 1;
}

/* A soldier's heated kit part, XPack2's jet pack: the first of his
 * ActiveKitParts that is not waiting on its activater (state 4) and whose
 * template has heat (active + passive heat > 0, ActiveKitPart::hasHeat) --
 * the part the client's HUD fills its jet pack bar from (bf42plus `kh`,
 * menu::Soldier::update 0x006E9690 in BF1942.exe). Out: its heat (0 cool, 1
 * overheated) and state (0 burning, 1 idling, 2 overheated, 3 off, 4 waiting
 * on its activater). 0 when he wears none or a read fails.
 *   lnxded: the list at soldier+0x11c (BFSoldier::
 *     getDamageDampingFromActiveKitParts 0x0827ec00), state +0x108 and heat
 *     +0x110 (ActiveKitPart::update 0x082628e0), template heat +0x194/+0x198
 *     (ledger SWB-1).
 *   w32ded: the list at soldier+0x13c (handlePlayerInput's walk to
 *     ActiveKitPart::update, 0x004c4291), state +0x120 and heat +0x128
 *     (ActiveKitPart::update 0x0050c4b0: the cooling at template+0x250 off
 *     +0x128 at 0x0050c839), template heat +0x248/+0x24c. */
static int kit_heat(uint32_t obj, float *heat, int *state)
{
    if (!T->sol_kitparts_off) return 0;
    uint32_t head = read_u32(obj + T->sol_kitparts_off);
    if (head < 0x1000) return 0;
    uint32_t node = read_u32(head);
    /* A soldier wears a handful of parts; the bound guards the walk against
     * a list read mid-change. */
    for (int n = 0; node >= 0x1000 && node != head && n < 16; n++) {
        uint32_t part = read_u32(node + 8);
        if (part >= 0x1000 && (int)read_u32(part + T->akp_state_off) != 4) {
            uint32_t tmpl = read_u32(part + T->obj_tmpl_off);
            float active = 0.0f, passive = 0.0f;
            if (tmpl >= 0x1000 && rd(&active, 4, tmpl + T->akpt_heat_off) && rd(&passive, 4, tmpl + T->akpt_heat_off + 4)
                && active + passive > 0.0f) {
                float h = 0.0f;
                if (!rd(&h, 4, part + T->akp_heat_off) || !(h > -10.0f && h < 10.0f)) return 0;
                *heat = h;
                *state = (int)read_u32(part + T->akp_state_off);
                return 1;
            }
        }
        node = read_u32(node);
    }
    return 0;
}

/* Soldier pass (roots only, vtable-identified): the animation state machines
 * (BFSoldier::getAnimationState 0x0826d060: soldier+0x2b4 + i*0x44 -- lower
 * machine i=0, upper i=1), the held item (getActiveItemIndex 0x0827f920:
 * +0x3b8) and the state bits (getStateBits 0x0827e1c0: +0x3e6). */
static void sample_soldier(uint32_t obj, uint32_t nid)
{
    int lower = (int)read_u32(obj + T->sol_lower_off);
    int upper = (int)read_u32(obj + T->sol_upper_off);
    int item = (int)read_u32(obj + T->sol_item_off);
    int bits = 0;
    rd(&bits, 2, obj + T->sol_bits_off);
    /* The aim the client is sent (BFSoldierNetworkable::updateStateMask
     * 0x082224e0 copies these two into its +0x68/+0x6c; a client file's
     * pitch and twist are the same numbers, ledger P-4). */
    float pitch = 0.0f, twist = 0.0f;
    if (T->sol_aim_pitch_off) rd(&pitch, 4, obj + T->sol_aim_pitch_off);
    if (T->sol_aim_twist_off) rd(&twist, 4, obj + T->sol_aim_twist_off);
    if (!(pitch > -360.0f && pitch < 360.0f)) pitch = 0.0f;
    if (!(twist > -360.0f && twist < 360.0f)) twist = 0.0f;

    SoldierTracked *s = 0;
    for (int i = 0; i < g_soldiers_n; i++)
        if (g_soldiers[i].nid == nid) { s = &g_soldiers[i]; break; }
    if (!s) {
        if (g_soldiers_n >= MAX_SOLDIERS) return;
        s = &g_soldiers[g_soldiers_n++];
        memset(s, 0, sizeof(*s));
        s->nid = nid;
        s->lower = -1; s->upper = -1; s->item = -1; s->bits = -1;
    }
    s->seen = 1;
    /* The held weapon's magazines, [nid, loaded, reserve, spares, item], on
     * change (sweep entry 11). A soldier with nothing to count (a knife, a
     * read that fails) writes nothing, and the last entry stands. */
    int32_t mag = 0, reserve = 0, spares = 0;
    if (held_ammo(obj, item, &mag, &reserve, &spares)) {
        int32_t am[4] = { mag, reserve, spares, item };
        /* At once: a first entry, another item, other spares, or a round or
         * three gone. A pack's count that swings by more (the wrench's
         * 3000 / 2991 every other tick, 2026-11-01 lab round) at most every
         * AM_GAP_S, so the line carries where it stands, not each swing. */
        int now_due = !s->am_written || am[3] != s->am[3] || am[2] != s->am[2]
            || (am[0] < s->am[0] && s->am[0] - am[0] <= 3);
        if (memcmp(am, s->am, sizeof(am)) != 0 && (now_due || g_t - s->am_t >= AM_GAP_S)) {
            s->am_written = 1;
            s->am_t = g_t;
            memcpy(s->am, am, sizeof(am));
            char entry[96], *e = entry;
            *e++ = '['; e = put_u(e, nid);
            for (int k = 0; k < 4; k++) { *e++ = ','; e = put_i(e, am[k]); }
            *e++ = ']'; *e = 0;
            acc_add(&g_acc_am, entry);
        }
    }
    /* His jet pack's heat and state, [nid, heat, state], when the state
     * changes or the heat moves by 0.005. */
    float kh_heat = 0.0f;
    int kh_state = 0;
    if (kit_heat(obj, &kh_heat, &kh_state)
        && (!s->kh_written || kh_state != s->kh_state || fabsf(kh_heat - s->kh_heat) >= 0.005f)) {
        s->kh_written = 1;
        s->kh_heat = kh_heat;
        s->kh_state = kh_state;
        char entry[64], *e = entry;
        *e++ = '['; e = put_u(e, nid); *e++ = ','; e = put_f(e, kh_heat, 3); *e++ = ','; e = put_i(e, kh_state);
        *e++ = ']'; *e = 0;
        acc_add(&g_acc_kh, entry);
    }
    if (s->lower == lower && s->upper == upper && s->item == item && s->bits == bits
        && fabsf(s->pitch - pitch) < 0.25f && fabsf(s->twist - twist) < 0.25f) return;
    s->lower = lower; s->upper = upper; s->item = item; s->bits = bits;
    s->pitch = pitch; s->twist = twist;
    char entry[128], *e = entry;
    *e++ = '['; e = put_u(e, nid); *e++ = ','; e = put_i(e, lower); *e++ = ','; e = put_i(e, upper);
    *e++ = ','; e = put_f(e, pitch, 1); *e++ = ','; e = put_f(e, twist, 1);
    *e++ = ','; e = put_i(e, item); *e++ = ','; e = put_i(e, bits);
    *e++ = ']'; *e = 0;
    acc_add(&g_acc_st, entry);
    if (!g_anim_written) { write_anim_states(g_t); g_anim_written = 1; }
}

/* Drop the soldiers this sample's walk did not see as live roots: the dead
 * (every spawn is a new soldier object), and the seated (a seated soldier is
 * a child; he comes back with a fresh st line). The table holds MAX_SOLDIERS
 * at a time, not per round. */
static void soldiers_prune(void)
{
    int w = 0;
    for (int i = 0; i < g_soldiers_n; i++) {
        if (!g_soldiers[i].seen) continue;
        if (w != i) g_soldiers[w] = g_soldiers[i];
        w++;
    }
    g_soldiers_n = w;
}

/* --- the roster and the level ---------------------------------------------- */

static uint32_t kit_net_id_of(uint32_t soldier);

/* PlayerManager::getPlayers: the list at pm_list_off; a node: next +0,
 * BFPlayer* at pl_node_player_off (GameServer::updateGameLogic walks it so).
 * BFPlayer: id u16 bf_id_off, name string bf_name_off, ai byte bf_ai_off,
 * team bf_team_off, and -- the fields GameEventManager::createPlayer
 * 0x0812d080 fills its event from: the controlled object (vehicle)
 * bf_veh_off, the camera bf_cam_off. The kit is NOT a BFPlayer field (the
 * event builder takes it from the soldier's template, class id 0x9493): the
 * real createPlayer/pickupKit events the detour captures carry it, so with
 * the hook active no kit is written here. */
static void write_create_player(const Plyr *pl, uintptr_t p, int ai, uint32_t veh)
{
    /* Synthesised createPlayer (hook inactive or the join's events went
     * by): the ids the event builder fills from bf_veh_off and bf_cam_off --
     * vehicle/controlled and camera. */
    uint32_t cam = read_u32(p + T->bf_cam_off);
    uint32_t cam_nid = cam > 0x1000 ? T->net_id_of(cam) : 0;
    uint32_t veh_nid = veh > 0x1000 ? T->net_id_of(veh) : 0;
    char esc[400];   /* 63 bytes, every one \u00XX at worst */
    json_escape(pl->name, esc, sizeof(esc));
    char line[768];
    snprintf(line, sizeof(line),
        "{\"k\":\"e\",\"t\":%.3f,\"e\":\"createPlayer\",\"pid\":%d,"
        "\"name\":\"%s\",\"team\":%d,\"ai\":%d"
        ",\"vehNetId\":%u,\"camNetId\":%u,\"kitNetId\":%u}",
        g_t, pl->pid, esc, pl->team, ai, veh_nid, cam_nid, pl->kit_nid);
    write_line(line);
}

/* A synthesised destroyPlayer: the roster walks stopped finding him, or his
 * pid now has another name. What was said for him, and his name for the
 * chat, go with him. */
static void write_destroy_player(const Plyr *pl)
{
    char line[128];
    snprintf(line, sizeof(line),
        "{\"k\":\"e\",\"t\":%.3f,\"e\":\"destroyPlayer\",\"pid\":%d}", g_t, pl->pid);
    write_line(line);
    said_player_ends(pl->pid, pl->name);
    who_set(pl->pid, 0, 0);
}

/* The roster walk, once a sample. It makes the events a round with no
 * client never has (createPlayer, destroyPlayer, setTeam, pickupKit,
 * control) and writes each player's seat (p) and each bot's AI LOD (lod)
 * when they change. */
/* A bot's active behaviour and change target (bai), on change: `[pid,
 * behaviour vptr, change target handle, x, y, z, target net id]`. The behaviour is
 * BotMain::getActiveBehaviour 0x08525fd0's (`bot+0x70`[`*bot+0x4c`]), named
 * offline by its vtable symbol; the target is BotMain+0x198
 * (`setChangeTarget` 0x0852e8d0), the unit a Change plan's ChangeVehicle
 * instruction sets every tick it runs (AI-138), 0 otherwise. Its position is
 * the unit's Information position (handle -> informationManager slot,
 * Information+0x20 -> AIObject vt+0x1c), the point BAPConObjectDistance
 * measures to. Tick mode only: the position is a call into the game. */
static void sample_bot_ai(Plyr *pl, int pid, uint32_t bot)
{
#if REC_TICK
    if (!T->bot_active_beh_idx_off || !g_in_sample) return;
    uint32_t idxp = read_u32(bot + T->bot_active_beh_idx_off);
    uint32_t behs = read_u32(bot + T->bot_behaviours_off);
    uint32_t beh = 0;
    if (idxp >= 0x1000 && behs >= 0x1000) {
        uint32_t idx = read_u32(idxp);
        if (idx < 64) {
            uint32_t b = read_u32(behs + idx * 4);
            if (b >= 0x1000) beh = read_u32(b);
        }
    }
    uint32_t h = read_u32(bot + T->bot_change_target_off);
    if (pl->bai_written && beh == pl->bai_beh && h == pl->bai_target) return;
    float x = 0, y = 0, z = 0;
    uint32_t nid = 0;
    if (h & 0xffffu) {
        /* `*informationManager` is the slot array's base (0x0855e0c0:
         * `*informationManager + idx * 8`), the symbol a pointer to it. */
        uint32_t imp = read_u32(T->information_manager_ptr);
        uint32_t im = imp >= 0x1000 ? read_u32(imp) : 0;
        if (im >= 0x1000) {
            uint32_t slot = im + (h & 0xffffu) * 8u;
            uint16_t gen = 0;
            rd(&gen, 2, slot - 2);
            uint32_t info = read_u32(slot - 8);
            if (gen == (h >> 16) && info >= 0x1000) {
                uint32_t obj = read_u32(info + 0x20);
                if (obj >= 0x1000) {
                    typedef float *(*getpos_fn)(uint32_t);
                    uint32_t fa = read_u32(read_u32(obj) + 0x1c);
                    /* Only into the server's own code, and fenced like a
                     * read: a garbage slot is skipped, a fault in the call
                     * is the guard's. */
                    if (fa >= T->code_lo && fa < T->code_hi) {
                        g_in_read = 1;
                        float *pos = ((getpos_fn)(uintptr_t)fa)(obj);
                        g_in_read = 0;
                        float v[3];
                        if (pos && rd(v, sizeof(v), (uintptr_t)pos)) { x = v[0]; y = v[1]; z = v[2]; }
                    }
                    /* AIObjectReal::getObject 0x085d7b60: the IObject at +0x3c. */
                    uint32_t io = read_u32(obj + 0x3c);
                    if (io >= 0x1000 && T->net_id_of) nid = T->net_id_of(io);
                }
            }
        }
    }
    pl->bai_written = 1; pl->bai_beh = beh; pl->bai_target = h;
    char entry[128];
    snprintf(entry, sizeof(entry), "[%d,%u,%u,%.2f,%.2f,%.2f,%u]", pid, beh, h, x, y, z, nid);
    acc_add(&g_acc_bai, entry);
#else
    (void)pl; (void)pid; (void)bot;
#endif
}

static void record_event(int type, const uint8_t *buf, size_t len, double now, double t);

static void sample_players(void)
{
    uint32_t pm = read_u32(T->player_manager_ptr);
    if (!pm || pm < 0x1000) return;

    /* The list: lnxded keeps the header node embedded at pm+pm_list_off;
     * w32ded's pm vtable slot 0x2c returns pm+0xc and the raw walk starts at
     * the sentinel pointer *(pm+0x10) -- see research/w32ded-offsets.md pass 4. */
    uint32_t list = T->pm_sentinel_indirect
        ? read_u32(pm + T->pm_list_off) : pm + T->pm_list_off;
    if (list < 0x1000) return;
    uint32_t node = read_u32(list);
    /* The BotManager, by its vptr: IBotManager::instance holds it, or its
     * IBotManager base bm_iface_adj into it. */
    uint32_t bm = 0;
    if (T->bm_iface_ptr) {
        static int said;
        uint32_t inst = read_u32(T->bm_iface_ptr);
        if (inst >= 0x1000 && read_u32(inst) == T->vt_bot_manager) bm = inst;
        else if (inst >= 0x1000 && read_u32(inst - T->bm_iface_adj) == T->vt_bot_manager)
            bm = inst - T->bm_iface_adj;
        if (bm && !said) {
            said = 1;
            fprintf(stderr, "recorder: BotManager at IBotManager::instance%s\n",
                    bm == inst ? "" : " - adj");
        }
    }
    /* Who this walk saw, by index into g_players. */
    unsigned char seen[MAX_PLAYERS] = { 0 };
    int complete = 0;
    for (int i = 0; i < MAX_PLAYERS + 8; i++) {
        if (node == list) { complete = 1; break; }
        if (node < 0x1000) break;
        uint32_t p = read_u32(node + T->pl_node_player_off);
        node = read_u32(node);
        if (!p || p < 0x1000) break;

        /* getId: 0 is a real player (the first human to join), so a failed
         * read shows as an empty name below, not as pid 0. */
        int pid = read_u32(p + T->bf_id_off) & 0xffff;

        char name[64] = "";
        /* The name only when the player object or its name string changed
         * since the last walk (the read can be a system call a player). A
         * target that reads names itself (read_player_name: w32ded's
         * Dinkumware string, whose first word is not its characters) has
         * bf_name_off 0 and is read every walk. */
        uint32_t name_ptr = T->bf_name_off ? read_u32(p + T->bf_name_off) : 0;
        Plyr *known = 0;
        for (int j = 0; j < g_players_n; j++)
            if (g_players[j].pid == pid) { known = &g_players[j]; break; }
        if (known && name_ptr && known->bf == p && known->name_ptr == name_ptr) {
            snprintf(name, sizeof(name), "%s", known->name);
        } else {
            if (T->read_player_name) T->read_player_name(p, name, sizeof(name));
            else T->read_string(p + T->bf_name_off, name, sizeof(name));
        }
        if (!name[0]) continue;
        int ai = T->read_player_ai
            ? T->read_player_ai(p) : (int)(read_u32(p + T->bf_ai_off) & 0xff);
        int team = read_u32(p + T->bf_team_off);
        uint32_t veh = read_u32(p + T->bf_veh_off);
        uint32_t nid = veh > 0x1000 ? T->net_id_of(veh) : 0;

        Plyr *pl = known;

        /* A pid the server handed to someone else since we last looked (a
         * public server reuses them): the old player left, a new one came. */
        if (pl && name[0] && strcmp(name, pl->name) != 0) {
            write_destroy_player(pl);
            int slot = (int)(pl - g_players);
            g_players[slot] = g_players[--g_players_n];
            seen[slot] = seen[g_players_n];
            pl = 0;
        }
        /* A player this file has not met. Before his kit and his object
         * are looked at: what the pid's last player was said to hold is not
         * a repeat of his. */
        if (!pl) said_player_begins(pid, name);

        /* The kit he carries: resolved only when his controlled object
         * changes (a spawn binds a fresh soldier and a fresh kit). */
        uint32_t kit_nid = 0;
        if (!pl || nid != pl->soldier_nid) {
            kit_nid = nid ? kit_net_id_of(veh) : 0;
            if (kit_nid) {
                kit_watch_add(kit_nid);
            }
            if (kit_nid && !already_said(g_last_kit, pid, kit_nid)) {
                /* The pickupKit event the engine would have sent (the join's
                 * database sends it once; a recorder that starts with the
                 * round catches none). The viewer binds the soldier's kit
                 * from it. */
                char line[256];
                snprintf(line, sizeof(line),
                    "{\"k\":\"e\",\"t\":%.3f,\"e\":\"pickupKit\",\"pid\":%d,\"netId\":%u}",
                    g_t, pid, kit_nid);
                write_line(line);
            }
        }

        if (!pl) {
            if (g_players_n >= MAX_PLAYERS) continue;
            pl = &g_players[g_players_n++];
            memset(pl, 0, sizeof(*pl));
            pl->lod = -2;
            pl->pid = pid;
            snprintf(pl->name, sizeof(pl->name), "%s", name);
            pl->kit_nid = kit_nid;
            pl->team = team;
            write_create_player(pl, p, ai, veh);
            who_set(pid, name, team);
        } else {
            if (kit_nid && kit_nid != pl->kit_nid) pl->kit_nid = kit_nid;
            if (team != pl->team) {
                pl->team = team;
                who_set(pid, name, team);
                char line[256];
                snprintf(line, sizeof(line),
                    "{\"k\":\"e\",\"t\":%.3f,\"e\":\"setTeam\",\"pid\":%d,\"team\":%d}",
                    g_t, pid, team);
                write_line(line);
            }
        }
        pl->missing = 0;
        pl->bf = p;
        pl->name_ptr = name_ptr;
        seen[pl - g_players] = 1;

        /* What the player controls now: his soldier on spawning, his free
         * camera on death. The real events say this too (hook active); the
         * sampled fallback only runs when they are absent, and the viewer
         * folds both into the same control store. */
        if (nid != pl->soldier_nid) {
            pl->soldier_nid = nid;
            if (nid && !already_said(g_last_control, pid, nid)) {
                char line[256];
                snprintf(line, sizeof(line),
                    "{\"k\":\"e\",\"t\":%.3f,\"e\":\"control\",\"pid\":%d,\"netId\":%u}",
                    g_t, pid, nid);
                write_line(line);
            }
        }

        /* The seat: the client's p entry [pid, team, vehicle, root, seat,
         * triggers]. The control object is what the ghost manager replicates
         * as the client's (GhostManager::updatePlayerControlObject 0x08142210
         * calls getVehicle 0x080560c0: BFPlayer+0x4c): the soldier on foot,
         * the seat's object in a vehicle, the free camera when dead. Its root
         * is the hull; the seat is the int setVehicle 0x08052310 stores beside
         * it. Matched the client's p records seat for seat (2026-10-04). */
        if (T->bf_ctrl_off) {
            uint32_t ctrl = read_u32(p + T->bf_ctrl_off);
            uint32_t vehicle = ctrl >= 0x1000 ? T->net_id_of(ctrl) : 0;
            uintptr_t croot = ctrl >= 0x1000 ? root_of(ctrl) : 0;
            uint32_t root = croot >= 0x1000 ? T->net_id_of(croot) : 0;
            int seat = (int)read_u32(p + T->bf_seat_off);
            if (seat < 0 || seat > 64) seat = 0;
            uint8_t tb[2] = { 0, 0 };
            rd(tb, 2, p + T->bf_trig_off);
            int trig = (tb[0] ? 1 : 0) | (tb[1] ? 2 : 0);
            if (vehicle && (!pl->p_written || vehicle != pl->p_vehicle || root != pl->p_root
                            || seat != pl->p_seat || trig != pl->p_trig || team != pl->p_team)) {
                pl->p_written = 1;
                pl->p_vehicle = vehicle; pl->p_root = root; pl->p_seat = seat;
                pl->p_trig = trig; pl->p_team = team;
                char entry[96];
                snprintf(entry, sizeof(entry), "[%d,%d,%u,%u,%d,%d]",
                         pid, team, vehicle, root ? root : vehicle, seat, trig);
                acc_add(&g_acc_p, entry);
            }
        }

        /* The board's counters, the client's score board columns 3..6 and
         * its medal cells (ledger MEME-25): [pid, score, kills, deaths,
         * ping, gold, silver, bronze], on change. The server's own copies,
         * which ScoreManager::scoreEvent 0x081617c0 and giveMedal
         * 0x081533f0 write and the GameSpy report (bfPlayersCallback
         * 0x0804d3f0) reads: every player's, bots' included. */
        if (T->bf_score_off) {
            int32_t v[7];
            v[0] = (int32_t)read_u32(p + T->bf_score_off);
            v[1] = (int32_t)read_u32(p + T->bf_kills_off);
            v[2] = (int32_t)read_u32(p + T->bf_deaths_off);
            v[3] = (int32_t)read_u32(p + T->bf_ping_off);
            for (int m = 0; m < 3; m++) v[4 + m] = (int32_t)read_u32(p + T->bf_medals_off + 4u * (uint32_t)m);
            if (!pl->ps_written || memcmp(v, pl->ps, sizeof(v)) != 0) {
                pl->ps_written = 1;
                memcpy(pl->ps, v, sizeof(v));
                char entry[128];
                snprintf(entry, sizeof(entry), "[%d,%d,%d,%d,%d,%d,%d,%d]",
                         pid, v[0], v[1], v[2], v[3], v[4], v[5], v[6]);
                acc_add(&g_acc_ps, entry);
            }
        }

#if REC_TICK
        /* A flag in his hands (CTF): BFPlayer+0x13c, which Flag::handlePickup
         * 0x08291d70 sets and Flag::handleDrop 0x08291df0 clears (ledger
         * CTF-2, CTF-3), every player's, bots' too. Each change is the
         * FlagHolderEvent (0x1e) the server sends a client in the same call
         * (GameServer::handlePickup / handleDrop), written as one: through
         * record_event, so the record is the queue's, which on_event no
         * longer writes. A player carrying at first sight is one too. */
        if (T->bf_flag_off) {
            uint8_t carries = 0;
            rd(&carries, 1, p + T->bf_flag_off);
            int now_flag = carries ? 1 : 0;
            if (now_flag != pl->flag) {
                pl->flag = now_flag;
                uint8_t fb[160];
                memset(fb, 0, sizeof(fb));
                fb[0] = (uint8_t)now_flag;
                fb[1] = (uint8_t)pid;
                record_event(0x1e, fb, 2, T->now_s(), g_t);
            }
        }
#endif

        /* A bot's AI LOD (AI-136): 0 near a human, 2 far from all of them.
         * At 2 the server runs it in less detail (no locomotion states, fake
         * fire, a hull that slides): the viewer can tell that from a capture
         * fault. BotManager::getBotFromPlayerId 0x0849c460's lookup. */
        if (ai && bm && pid < 256) {
            int lod = -1;
            uint32_t tbl = read_u32(bm + T->bm_pid_table_off);
            uint32_t bi = tbl >= 0x1000 ? read_u32(tbl + (uint32_t)pid * 4) : 0xffffffffu;
            uint32_t vb = read_u32(bm + T->bm_bots_off), ve = read_u32(bm + T->bm_bots_off + 4);
            if (bi != 0xffffffffu && vb >= 0x1000 && ve >= vb && bi < (ve - vb) / 4) {
                uint32_t e = read_u32(vb + bi * 4);
                uint32_t bot = e >= 0x1000 ? read_u32(e) : 0;
                if (bot >= 0x1000) lod = (int)read_u32(bot + T->bot_lod_off);
                if (bot >= 0x1000) sample_bot_ai(pl, pid, bot);
            }
            if (lod >= 0 && lod < 8 && lod != pl->lod) {
                pl->lod = lod;
                char entry[48];
                snprintf(entry, sizeof(entry), "[%d,%d]", pid, lod);
                acc_add(&g_acc_lod, entry);
            }
        }
    }

    /* Departures: only a walk that reached the list's end proves absence. */
    if (!complete) return;
    for (int j = 0; j < g_players_n; ) {
        if (seen[j] || ++g_players[j].missing < PLAYER_GONE_WALKS) { j++; continue; }
        write_destroy_player(&g_players[j]);
        g_players[j] = g_players[--g_players_n];
        seen[j] = seen[g_players_n];
    }
}

/* The kit a soldier carries: the lookup GameEventManager::createPlayer
 * 0x0812d080 performs when it fills a createPlayer event's kitNetworkID --
 * the template must be BFSoldier's (class id 0x9493 via the template's
 * getClassID slot, vptr+0xc), then the soldier's getKit (vptr+0x17c) yields
 * a key the object manager resolves (vptr+0x20, fallback +0x24) to the kit
 * object. Two virtual calls on long-lived objects, from the sampler: the
 * same calls the server itself makes at every spawn. Returns the kit's net
 * id (0 when there is none). */
static uint32_t kit_net_id_of(uint32_t soldier)
{
    if (soldier < 0x1000) return 0;
    uint32_t tmpl = read_u32(soldier + T->obj_tmpl_off);
    if (tmpl < 0x1000) return 0;
    uint32_t tv = read_u32(tmpl);
    if (tv < 0x1000) return 0;
    if (T->sol_kitid_off) {
        /* The same lookup by safe reads. A virtual call from this thread
         * runs the engine's own std::map find on the objectManager's id map
         * while the game thread inserts and erases in it, and a freed node
         * there is a dead server, not a skipped sample. getClassID ==
         * kit_class_id is a BFSoldierTemplate (the only vtable carrying that
         * getClassID); getKitId is a field read; getObjectFromGrid and
         * getObjectFromNoCollisionGrid are finds in two id maps. */
        if (tv != T->vt_soldier_tmpl) return 0;
        uint32_t key = read_u32(soldier + T->sol_kitid_off);
        if (!key) return 0;
        uint32_t om = read_u32(T->object_manager_ptr);
        if (om < 0x1000) return 0;
        uintptr_t kit = rbtree_find_value(om + T->om_objmap1_off, key);
        if (kit < 0x1000 && T->om_objmap2_off)
            kit = rbtree_find_value(om + T->om_objmap2_off, key);
        return kit >= 0x1000 ? T->net_id_of(kit) : 0;
    }
    uint32_t fn = read_u32(tv + 0xc);   /* the template's getClassID */
    if (fn < 0x1000) return 0;
    /* fn = vtable slot value; a target may veto wild pointers (w32ded: the
     * sampler thread races destroys, and SEH is unavailable on i386). */
    if (T->vt_call_ok && !T->vt_call_ok(fn)) return 0;
    if (((uint32_t (REC_VTCALL *)(void *))fn)((void *)(uintptr_t)tmpl) != T->kit_class_id) return 0;
    uint32_t sv = read_u32(soldier);
    if (sv < 0x1000) return 0;
    uint32_t gk = read_u32(sv + T->kit_getkit_slot);
    if (gk < 0x1000) return 0;
    if (T->vt_call_ok && !T->vt_call_ok(gk)) return 0;
    uint32_t key = ((uint32_t (REC_VTCALL *)(void *))gk)((void *)(uintptr_t)soldier);
    if (!key) return 0;
    uint32_t om = read_u32(T->object_manager_ptr);
    if (om < 0x1000) return 0;
    uint32_t ov = read_u32(om);
    if (ov < 0x1000) return 0;
    uint32_t kit = 0;
    uint32_t f1 = read_u32(ov + T->om_get_slot1);
    /* fn = vtable slot value; a target may veto wild pointers (w32ded: the
     * sampler thread races destroys, and SEH is unavailable on i386). */
    if (T->vt_call_ok && !T->vt_call_ok(fn)) return 0;
    if (T->vt_call_ok && !T->vt_call_ok(f1)) return 0;
    if (f1 >= 0x1000) kit = ((uint32_t (REC_VTCALL *)(void *, uint32_t))f1)((void *)(uintptr_t)om, key);
    if (kit < 0x1000) {
        uint32_t f2 = read_u32(ov + T->om_get_slot2);
        if (f2 >= 0x1000 && !(T->vt_call_ok && !T->vt_call_ok(f2)))
            kit = ((uint32_t (REC_VTCALL *)(void *, uint32_t))f2)((void *)(uintptr_t)om, key);
    }
    return kit >= 0x1000 ? T->net_id_of(kit) : 0;
}

/* The level and the mode, from the setup's current level entry
 * (Setup::getCurrentLevel 0x080bfeb0: the entry at setup_level_off, name
 * string +0, gpm enum +4; the enum's words from stringToGPM 0x08060620:
 * CQ=2, TDM=3, COOP=4, OBJECTIVEMODE=5). */
/* The level this file is recording (empty until write_level ran). */
static char g_level_name[64];

/* The setup's current level name and gpm enum. The name is empty when the
 * setup cannot be read (w32ded: its global is not located). */
static void read_level(char *level, size_t cap, uint32_t *gpm)
{
    level[0] = 0;
    *gpm = 0;
    uint32_t setup = read_u32(T->setup_ptr);
    if (!setup || setup < 0x1000) return;
    T->read_string(setup + T->setup_level_off, level, cap);
    *gpm = read_u32(setup + T->setup_gpm_off);
}

/* A setLevel record made from the setup, once a file; a join's own
 * SetLevelEvent (0x36) is written as well when there is one. Tried each
 * sample until the level has a name, and that name is what the sampler's
 * level-change check compares against. */
static void write_level(void)
{
    char level[64];
    uint32_t gpm;
    read_level(level, sizeof(level), &gpm);
    if (!level[0]) return;
    /* 1 is CTF: MapEvent's GamePlayMode byte numbers the modes this way. */
    const char *mode = gpm == 2 ? "Conquest" : gpm == 3 ? "Tdm"
                     : gpm == 4 ? "CoOp" : gpm == 5 ? "ObjectiveMode"
                     : gpm == 1 ? "Ctf" : "";
    char esc[128];
    json_escape(level, esc, sizeof(esc));
    char line[256];
    snprintf(line, sizeof(line),
        "{\"k\":\"e\",\"t\":%.3f,\"e\":\"setLevel\",\"level\":\"%s\",\"mode\":\"%s\"}",
        g_t, esc, mode);
    write_line(line);
    g_level_written = 1;
    snprintf(g_level_name, sizeof(g_level_name), "%s", level);
    fprintf(stderr, "recorder: level %s mode %s (gpm %u)\n", level, mode, gpm);
}

/* A new round does not send a join handshake to existing clients. Read its
 * active mod directly; if unavailable, the current campaign entry names the
 * requested mod. Older files have neither if nobody joined during the round. */
static void write_round_mod(void)
{
    g_next_mod_check = g_t + 1.0;
    uint32_t setup = read_u32(T->setup_ptr);
    if (setup < 0x1000) return;

    char mod[64] = "", version[64] = "";
    if (T->setup_mod_off) T->read_string(setup + T->setup_mod_off, mod, sizeof(mod));
    enum ModSource source = mod[0] && strcmp(mod, "(NONE)") ? MOD_ACTIVE : MOD_UNKNOWN;
    if (source == MOD_UNKNOWN && T->setup_campaign_mod_off) {
        T->read_string(setup + T->setup_campaign_mod_off, mod, sizeof(mod));
        for (char *c = mod; *c; c++) *c = (char)tolower((unsigned char)*c);
        // A rotation can list a base-game map even when a mod is loaded.
        if (mod[0] && strcmp(mod, "(none)") && strcmp(mod, "bf1942")) source = MOD_CAMPAIGN;
    }
    if (source <= g_mod_source) return;
    if (source == MOD_ACTIVE && T->setup_mod_version_off)
        T->read_string(setup + T->setup_mod_version_off, version, sizeof(version));

    char mod_json[sizeof(mod) * 6], version_json[sizeof(version) * 6], line[896];
    json_escape(mod, mod_json, sizeof(mod_json));
    json_escape(version, version_json, sizeof(version_json));
    snprintf(line, sizeof(line),
        "{\"k\":\"e\",\"t\":%.3f,\"e\":\"serverInfo\",\"mod\":\"%s\",\"modSource\":\"%s\"%s%s%s}",
        g_t, mod_json, source == MOD_ACTIVE ? "serverSetup" : "campaignEntry",
        version[0] ? ",\"modVersion\":\"" : "", version_json, version[0] ? "\"" : "");
    write_line(line);
    g_mod_source = source;
}

/* --- the event detour (game thread) ------------------------------------------ */

/* Held events: what arrives while no file is open (before the first level,
 * and between one level's file and the next) and still holds when the next
 * file opens is written at its head, at t 0. What is held is state, one
 * line a key, the latest: the event's type, with the player or the net id
 * it is about (held_take_locked has the table). A moment is not held: at
 * t 0 of another round a kill, a chat line or the old round's clock would
 * be wrong.
 *
 * A ring in arrival order, HELD_MAX lines; when it is full the oldest
 * goes. */
#define HELD_MAX 1024
#define HELD_KEY(type, id) (((uint32_t)(type) << 16) | ((uint32_t)(id) & 0xffffu))

typedef struct { uint32_t key; char line[768]; } HeldEvent;   /* key 0: withdrawn */
static HeldEvent *g_held;
static int g_held_first, g_held_n;   /* the oldest's index, and how many */

/* Hold `line` under `key`, in the place of the line the key already has. */
static void held_put_locked(uint32_t key, const char *line)
{
    HeldEvent *h = 0;
    for (int i = 0; i < g_held_n && !h; i++) {
        HeldEvent *c = &g_held[(g_held_first + i) % HELD_MAX];
        if (c->key == key) h = c;
    }
    if (!h) {
        if (g_held_n == HELD_MAX) {   /* full: the oldest makes room */
            g_held_first = (g_held_first + 1) % HELD_MAX;
            g_held_n--;
        }
        h = &g_held[(g_held_first + g_held_n++) % HELD_MAX];
        h->key = key;
    }
    snprintf(h->line, sizeof(h->line), "%s", line);
}

/* What `key` holds no longer stands. */
static void held_drop_locked(uint32_t key)
{
    for (int i = 0; i < g_held_n; i++) {
        HeldEvent *c = &g_held[(g_held_first + i) % HELD_MAX];
        if (c->key == key) { c->key = 0; return; }
    }
}

/* An event with no file open: `id` is the player or net id it is about.
 * With the write lock held: game-thread events and the sampler's open race
 * for the file, so the check and this are one locked step (emit_line). */
static void held_take_locked(const char *line, int type, uint32_t id)
{
    /* Only while a run's config has recording on, and not after it gave up. */
    if (!g_held || !g_on) return;
    switch (type) {
        /* How things stand, whatever came before: the level, the rules, the
         * server's name, mod and pack, the round's status, the end of a
         * join's database (the viewer takes what precedes it as standing,
         * not as made then). */
        case 0x36: case 0x16: case 0x1a: case 0x1b: case 0x14: case 0x24: case 0x34:
            held_put_locked(HELD_KEY(type, 0), line);
            break;
        /* A player's: that he is there, his side, his object, his kit, his
         * seat. */
        case 0x08: case 0x39: case 0x09: case 0x23: case 0x0a:
        /* A net id's: the object on it, the pool that starts at it. */
        case 0x07: case 0x05:
        /* The server's welcome lines, by their id, and the map rotation, an
         * entry a key (emit_event_json makes the key from its map, mode and
         * mod): each join is sent them again, and they stand all round. */
        case 0x17: case 0x13:
            held_put_locked(HELD_KEY(type, id), line);
            break;
        case 0x0c:   /* he left: nothing of his stands */
            held_drop_locked(HELD_KEY(0x08, id));
            held_drop_locked(HELD_KEY(0x39, id));
            held_drop_locked(HELD_KEY(0x09, id));
            held_drop_locked(HELD_KEY(0x23, id));
            held_drop_locked(HELD_KEY(0x0a, id));
            break;
        case 0x0b:   /* he got out */
            held_drop_locked(HELD_KEY(0x0a, id));
            break;
        case 0x06:   /* the object is gone; most are the last level's teardown */
            held_drop_locked(HELD_KEY(0x07, id));
            held_drop_locked(HELD_KEY(0x05, id));
            break;
        /* Moments: a kill or a score (0x2a), a chat piece (0x28), a radio
         * message (0x3a), the round clock at another time (0x29, 0x04), a
         * vote (0x12), a hit's direction (0x3c), a refill (0x27), the
         * round-end tallies (0x30..0x32), a connection's session id (0x37),
         * a flag taken or let go (0x1e), and the events written raw (0x0e,
         * 0x25, 0x3b). Heals (type -1) are moments too. */
        default:
            break;
    }
}

/* With the write lock held (the sampler, right after it opened the file):
 * written through write_line_locked, never write_line. */
static void held_flush_locked(void)
{
    /* In arrival order, at t 0 (what came before the file existed). */
    for (int i = 0; i < g_held_n; i++) {
        const HeldEvent *h = &g_held[(g_held_first + i) % HELD_MAX];
        if (h->key) write_line_locked(h->line);
    }
    g_held_first = g_held_n = 0;
}

/* A round's PLAYING has been written in the open file. */
static int g_round_played;
/* A new round began on the same level: the sampler closes the file at its
 * next pass (`split_file`, which only it may call), and until then every
 * event is also held, so the next file opens on how things stand. */
static volatile int g_round_split;

/* A gameStatus line's status, -1 when it names none. */
static int status_of(const char *line)
{
    const char *at = strstr(line, "\"status\":");
    return at ? atoi(at + 9) : -1;
}

/* Hold an open file's line for the next one: stamped t 0 there, as what
 * came before it is (its stamp is this file's clock). */
static void held_take_next_locked(const char *line, int type, uint32_t id)
{
    char out[768];
    const char *at = strstr(line, "\"t\":");
    if (!at) { held_take_locked(line, type, id); return; }
    const char *rest = at + 4;
    while (*rest == '-' || *rest == '.' || (*rest >= '0' && *rest <= '9')) rest++;
    snprintf(out, sizeof(out), "%.*s\"t\":0.000%s", (int)(at - line), line, rest);
    held_take_locked(out, type, id);
}

/* An event line: into the file, or held (or not) until there is one.
 *
 * A server on one level on repeat never unloads it, so the level's own split
 * never comes: owlserver's Berlin wrote two empty rounds, a round waited out
 * alone and the 1v1 that followed into one 79-minute file (q8uwcxrjcg). A
 * PREGAME after this file's PLAYING is a new round, whether or not an end
 * came before it (a reset for the player minimum sends none): it goes to the
 * next file, and so does what follows it. A join is sent the status again,
 * so a status only repeated is not a change; one before PLAYING (the file
 * opened in a pre-game) splits nothing. */
static void emit_line(const char *line, int type, uint32_t id)
{
    T->rec_lock();
    if (file_is_open()) {
        int status = type == 0x24 ? status_of(line) : -1;
        if (status == 3 && g_round_played && !g_round_split) {
            g_round_split = 1;
            held_take_next_locked(line, type, id);
        } else {
            if (status == 1) g_round_played = 1;
            write_line_locked(line);
            if (g_round_split) held_take_next_locked(line, type, id);
        }
    } else {
        held_take_locked(line, type, id);
    }
    T->rec_unlock();
}

/* An event's stamp: seconds into the open file, 0 with none. g_t0 is read
 * once: thread mode's sampler zeroes it when it closes a file. */
static double stamp_of(double now)
{
    double t0 = g_t0;
    return t0 > 0.0 ? now - t0 : 0.0;
}

#if REC_STAGE3
/* A gameStatus at an end: `status`, and the round's winner and victory type
 * as the ScoreManager holds them now (emit_event_json's 0x24 case), each
 * left out when the manager cannot be read. */
static void status_line(char *line, size_t cap, double t, unsigned status)
{
    uint32_t mgr = score_manager();
    int n = snprintf(line, cap, "{\"k\":\"e\",\"t\":%.3f,\"e\":\"gameStatus\",\"status\":%u", t, status);
    if (mgr && n > 0 && (size_t)n < cap) {
        uint8_t won = 0, kind = 0;
        if (rd(&won, 1, mgr + T->sm_winner_off) && rd(&kind, 1, mgr + T->sm_victory_off))
            n += snprintf(line + n, cap - (size_t)n, ",\"winner\":%u,\"victory\":%u", won, kind);
    }
    if (n > 0 && (size_t)n < cap) snprintf(line + n, cap - (size_t)n, "}");
}

#if REC_TICK
/* A round's end (gameStatus 2) heard in this tick, waiting for its victory
 * type: game thread only. */
static int g_status_due;
static double g_status_t;

/* The end of a tick (recorder_core_tick, every tick, sampled or not): the
 * round's end heard in it, with its result, now that gameStatusPlaying has
 * set the victory type too. Held like any gameStatus with no file open. */
static void status_end_of_tick(void)
{
    if (!g_status_due) return;
    g_status_due = 0;
    char line[256];
    status_line(line, sizeof(line), g_status_t, 2);
    emit_line(line, 0x24, 0);
}
#endif
#endif

/* The server's chat handler is hooked (recorder_chat_message): chat is
 * written whole from there, and not put together from its pieces. */
static volatile int g_chat_hooked;

static void emit_event_json(int type, const uint8_t *payload, size_t size, double now, double t);
static void pool_heard(uint32_t first, uint32_t tid, int32_t count);
static void pool_forget(uint32_t first);

/* Called from the stubs with the event the server just built. Payload after
 * the 12-byte GameEvent header (vptr, sequenceNumber, nextEvent). Struct
 * shapes are bf42plus src/bf/gameevent.h, which static_asserts them against
 * the client binary; the wire format is shared. */
static volatile int g_event_calls;
static int g_event_type_hist[64];
/* Set by the target when its _giveDamage and triggerSpecialGameEvent
 * detours are in. */
volatile int g_hitfrom_hooked, g_special_hooked;
static volatile int g_fire_calls, g_fire_written;

/* The events recorded in the last few milliseconds (game thread only).
 * sendGameEventToAll hands its event to GameEventManager::addEvent once per
 * connected client, which clones it into addEventToSendQueue; the per-client
 * GameServer senders (enterVehicle, radioMessage, handlePickup, ...) loop the
 * same way. With N clients one event reaches the hooks N (+1) times with the
 * same payload: those copies are dropped here. A ring, not only the last
 * event, so two fan-outs that interleave still collapse. */
#define FANOUT_WINDOW_S 0.005
#define FANOUT_RING 16
static struct { int type; size_t len; uint8_t payload[160]; double at; } g_recent[FANOUT_RING];
static int g_recent_next;
static void record_event(int type, const uint8_t *buf, size_t len, double now, double t);

static void on_event(uint32_t ev)
{
    g_event_calls++;
    if (!g_on || ev < 0x1000) return;
    /* getType: vtable slot 0 (GameEvent's first virtual). A real event on
     * the game's own thread: the call is as safe as the engine's own. */
    uint32_t vt = read_u32(ev);
    if (vt < 0x1000) return;
    uint32_t fn = read_u32(vt);
    if (fn < 0x1000) return;
    if (T->vt_call_ok && !T->vt_call_ok(fn)) return;
    int type = (int)((int (REC_VTCALL *)(void *))fn)((void *)(uintptr_t)ev);
    if (type >= 0 && type < 64) g_event_type_hist[type]++;
    if (type <= 0 || type > 0x3f) return;

    const uint8_t *p = (const uint8_t *)(uintptr_t)ev + 12;

    double now = T->now_s();
    double t = stamp_of(now);

    /* A ServerInfo event (0x1a) is a client's join handshake, never a map
     * change (its only builder is GameServer::processReceivedPackets): it is
     * recorded like any other event. Map changes are the sampler's to find
     * (split_if_new_level). */

    /* Each event's size with its 12-byte header, from its maker's
     * `mov ecx, sizeof(T)` (round-replay-capture section 2.2's table). The
     * payload is size - 12: exactly that is copied and compared. Copying
     * `size` from the payload read 12 bytes past the event, so a clone (whose
     * neighbours differ) never matched its original and every to-all event was
     * written once per connected client, plus once (2026-10-05). */
    /* Each type is named at its case in emit_event_json. The sizes from
     * 0x0e on were read from each maker's GameEventMakerMaker<T>::createEvent()
     * (its `push $size` before the allocator call; 2026-11-01, and the same as
     * bf42plus's eventSize reads in the client). */
    static const struct { int type; size_t size; } sizes[] = {
        { 0x04, 17 }, { 0x05, 22 }, { 0x06, 14 }, { 0x07, 43 }, { 0x08, 57 },
        { 0x09, 15 }, { 0x0a, 15 }, { 0x0b, 14 }, { 0x0c, 13 }, { 0x0e, 14 },
        { 0x12, 29 }, { 0x13, 112 }, { 0x14, 52 }, { 0x16, 31 }, { 0x17, 84 },
        { 0x1a, 63 }, { 0x1b, 45 }, { 0x1e, 14 }, { 0x23, 15 }, { 0x24, 51 },
        { 0x25, 14 }, { 0x27, 13 }, { 0x28, 38 }, { 0x29, 20 }, { 0x2a, 26 },
        { 0x30, 74 }, { 0x31, 74 }, { 0x32, 74 }, { 0x34, 12 }, { 0x36, 158 },
        { 0x37, 76 }, { 0x39, 14 }, { 0x3a, 16 }, { 0x3b, 16 }, { 0x3c, 14 },
    };
    size_t size = 0;
    for (unsigned i = 0; i < sizeof(sizes) / sizeof(sizes[0]); i++)
        if (sizes[i].type == type) { size = sizes[i].size; break; }
    if (size < 12) return;   /* an event this recorder does not decode */
    /* A hit's direction (0x3c) and a refill (0x27) go to one connection
     * each, and the queue cannot say whose: with the hooks that see every
     * player's (recorder_on_hit_from, recorder_on_special) in, those write
     * them, with the player, and the queue's copies are not written. */
    if ((type == 0x3c && g_hitfrom_hooked) || (type == 0x27 && g_special_hooked)) return;
    /* A flag's carrier (0x1e) goes to every connection, and to none with no
     * client: where the target names the carrier byte, the sampler writes
     * every change of it (sample_players), and the queue's copies are not
     * written. */
#if REC_STAGE3 && REC_TICK
    if (type == 0x1e && T->bf_flag_off) return;
#endif
    size_t len = size - 12;

    /* The payload into a zeroed local buffer: every read through the game's
     * own memory on the game thread, none past the event. */
    uint8_t buf[160];
    memset(buf, 0, sizeof(buf));
    if (len > sizeof(buf)) len = sizeof(buf);
    memcpy(buf, p, len);
    if (type == 0x28) {
        /* A chat piece's text[16] at +10 is written only up to the piece's
         * length at +9 (ChatFragmentEvent's ctor 0x08120d30: a strncpy of
         * that many, 15 at most). The rest is the allocator's and differs
         * from one receiver's copy to the next: zeroed, so the copies
         * compare equal and the text ends where the piece does. */
        size_t n = buf[9] > 15 ? 15 : buf[9];
        memset(buf + 10 + n, 0, 16 - n);
    }

    record_event(type, buf, len, now, t);
}

/* One event's payload: written unless the same was in the last few
 * milliseconds (a fan-out's copies, or an event the recorder made itself for
 * a round with no client and then heard from the queue as well). */
static void record_event(int type, const uint8_t *buf, size_t len, double now, double t)
{
    if (len > sizeof(g_recent[0].payload)) len = sizeof(g_recent[0].payload);
    for (int i = 0; i < FANOUT_RING; i++) {
        if (g_recent[i].type != type || g_recent[i].len != len) continue;
        if (now - g_recent[i].at >= FANOUT_WINDOW_S) continue;
        if (memcmp(buf, g_recent[i].payload, len) != 0) continue;
        g_recent[i].at = now;   /* a long fan-out stays one window */
        return;
    }
    int slot = g_recent_next;
    g_recent_next = (g_recent_next + 1) % FANOUT_RING;
    g_recent[slot].type = type;
    g_recent[slot].len = len;
    memcpy(g_recent[slot].payload, buf, len);
    g_recent[slot].at = now;

    emit_event_json(type, buf, len, now, t);
}

/* Entered from GCC 3.2 code, which keeps the stack 4-byte aligned; this
 * file is built for SSE and may keep 16-byte aligned spills. */
#define REC_GAME_THREAD_ENTRY __attribute__((force_align_arg_pointer))

/* GameServer::sendGameEventToAll: every to-all event, once. */
REC_GAME_THREAD_ENTRY void recorder_on_event(uint32_t ev)
{
    on_event(ev);
}

/* GameEventManager::addEventToSendQueue: what a connected client is sent
 * (the per-client senders, the to-all fan-out's clones, a joining client's
 * database). Dead while no client is connected. */
REC_GAME_THREAD_ENTRY void recorder_on_queue_event(uint32_t ev)
{
    on_event(ev);
}

/* GameServer::_giveDamage 0x0814b870, at 0x0814bd5e: for each player in a
 * seat of the damaged object, the sector the damage came from and its
 * strength, just worked out (ledger HFD-14: the
 * sector at ebp-0x206, the strength at ebp-0x1f8, the player in esi). The
 * server builds a HitFromPosEvent from them only when that player has a
 * client (getClient 0x08134250, then addEvent); here every player's is
 * recorded, bots' too, as `hitFrom` with his `pid`. The payload is the
 * event's two bytes and the player id after them, so two players' hits in
 * one tick are not one another's fan-out. */
REC_GAME_THREAD_ENTRY void recorder_on_hit_from(uint32_t bf, uint32_t sector, uint32_t strength)
{
    if (!g_on || bf < T->min_addr) return;
    uint32_t pid = read_u32(bf + T->bf_id_off) & 0xffff;
    uint8_t buf[160];
    memset(buf, 0, sizeof(buf));
    buf[0] = (uint8_t)sector;
    buf[1] = (uint8_t)strength;
    buf[2] = (uint8_t)pid;
    buf[3] = (uint8_t)(pid >> 8);
    double now = T->now_s();
    record_event(0x3c, buf, 4, now, stamp_of(now));
}

/* GameServer::triggerSpecialGameEvent(type, BFPlayer*) 0x081591a0, at entry.
 * Type 0 is a depot's refill: the server sends a SpecialGameEvent (0x27,
 * action 0) to the player's client alone, and to nobody for a bot. Type 1
 * sends nothing (it sets a flag on the client). Every player's refill is
 * recorded, as `special` with his `pid`; the payload is the action and the
 * player id after it. */
REC_GAME_THREAD_ENTRY void recorder_on_special(uint32_t type, uint32_t bf)
{
    if (!g_on || type != 0 || bf < T->min_addr) return;
    uint32_t pid = read_u32(bf + T->bf_id_off) & 0xffff;
    uint8_t buf[160];
    memset(buf, 0, sizeof(buf));
    buf[0] = 0;
    buf[1] = (uint8_t)pid;
    buf[2] = (uint8_t)(pid >> 8);
    double now = T->now_s();
    record_event(0x27, buf, 3, now, stamp_of(now));
}

/* A player's choice on the spawn screen (sweep entry 14): the spawn group and
 * kit the server will stand him on, written as `spawnPick` with his `pid`
 * when either differs from what he held (`was_group`, `was_kit`: BFPlayer
 * +0x90 and +0x80 before the write). The target's hooks call it: a human's
 * SpawnRequestEvent (0x2f, client to server, so on no send path) and a bot's
 * AIPlayer::setSpawnGroup / setSpawnKit (target_lnxded.c). Group 0 is none
 * (the request's clear, or the server's own zeroing after a spawn, which no
 * hook sees). Not held with no file open: a moment, not a standing state. */
void recorder_spawn_pick(uint32_t bf, int32_t group, int32_t kit, int32_t was_group, int32_t was_kit)
{
    if (!g_on || bf < T->min_addr) return;
    if (group == was_group && kit == was_kit) return;
    if (group < 0 || group > 0xffff || kit < 0 || kit > 0xff) return;
    uint32_t pid = read_u32(bf + T->bf_id_off) & 0xffff;
    double now = T->now_s();
    char line[160];
    snprintf(line, sizeof(line),
        "{\"k\":\"e\",\"t\":%.3f,\"e\":\"spawnPick\",\"pid\":%u,\"group\":%d,\"kit\":%d}",
        stamp_of(now), pid, (int)group, (int)kit);
    emit_line(line, 0x2f, pid);
}

#if REC_STAGE3
/* --- heals and repairs (sweep entry 13) ------------------------------------------
 *
 * The server's event log writes beginMedPack/endMedPack and beginRepair/
 * endRepair once per heal it applies (BFSoldier::useMedPack 0x082768d0 and
 * useRepairPack 0x08276100 log the begin, BFSoldier::handleUpdate
 * 0x08271e30 the end on the next frame without one): a pair every 0.06 s
 * while a medic holds his pack on someone. The recorder hooks the heals
 * themselves (target_lnxded.c) and writes a visit: one `heal` when a healer
 * starts on a target, one with "end":1 once HEAL_GAP_S has passed without a
 * heal of that target by that healer, `last` the stamp of the last heal.
 * Game thread only: the hooks and heals_end_of_tick run on it. */
#define MAX_HEALS 64
#define HEAL_GAP_S 1.0
enum { HEAL_MEDPACK = 0, HEAL_REPAIR = 1, HEAL_DEPOT = 2 };
static const char *const HEAL_KIND[] = { "medpack", "repair", "depot" };

typedef struct {
    int kind;
    uint32_t by, to;      /* the healer's soldier (a depot's object) and the target (soldier, armor or object) */
    double last;          /* T->now_s() of the last heal */
    int pid, to_pid;      /* the healer's and the patient's player ids, -1 none */
    uint32_t obj, depot;  /* the target's net id, the depot's root's net id */
} HealSess;
static HealSess g_heals[MAX_HEALS];
static int g_heals_n;

/* The player on foot in `soldier_nid`, as the roster walk last saw him. */
static int pid_of_soldier(uint32_t soldier_nid)
{
    if (!soldier_nid) return -1;
    for (int i = 0; i < g_players_n; i++)
        if (g_players[i].soldier_nid == soldier_nid) return g_players[i].pid;
    return -1;
}

/* The tracked root whose Armor is `armor`: its net id, 0 none. */
static uint32_t nid_of_armor(uintptr_t armor)
{
    for (int i = 0; armor >= 0x1000 && i < g_tracked_n; i++)
        if (g_tracked[i].armor_ptr == armor && !g_tracked[i].gone) return g_tracked[i].nid;
    return 0;
}

static void heal_line(const HealSess *h, int end, double t)
{
    char line[256];
    int n = snprintf(line, sizeof(line), "{\"k\":\"e\",\"t\":%.3f,\"e\":\"heal\",\"kind\":\"%s\"", t, HEAL_KIND[h->kind]);
    if (h->kind != HEAL_DEPOT) n += snprintf(line + n, sizeof(line) - (size_t)n, ",\"pid\":%d", h->pid);
    if (h->to_pid >= 0) n += snprintf(line + n, sizeof(line) - (size_t)n, ",\"to\":%d", h->to_pid);
    if (h->obj) n += snprintf(line + n, sizeof(line) - (size_t)n, ",\"obj\":%u", h->obj);
    if (h->depot) n += snprintf(line + n, sizeof(line) - (size_t)n, ",\"depot\":%u", h->depot);
    if (end) n += snprintf(line + n, sizeof(line) - (size_t)n, ",\"end\":1,\"last\":%.3f", stamp_of(h->last));
    if (n > 0 && (size_t)n < sizeof(line) - 2) {
        memcpy(line + n, "}", 2);
        emit_line(line, -1, 0);
    }
}

/* One heal: `by` the healer's soldier (a depot for HEAL_DEPOT), `to` the
 * target: a soldier for a medpack or a depot's heal, an Armor for a wrench,
 * a vehicle for a depot's repair. Starts a visit or keeps one going. */
static void heal_heard(int kind, uint32_t by, uint32_t to)
{
    if (!g_on || by < T->min_addr || to < T->min_addr) return;
    double now = T->now_s();
    for (int i = 0; i < g_heals_n; i++) {
        HealSess *h = &g_heals[i];
        if (h->kind == kind && h->by == by && h->to == to) { h->last = now; return; }
    }
    if (g_heals_n >= MAX_HEALS) return;
    HealSess *h = &g_heals[g_heals_n++];
    memset(h, 0, sizeof(*h));
    h->kind = kind; h->by = by; h->to = to; h->last = now;
    h->pid = h->to_pid = -1;
    if (kind == HEAL_DEPOT) {
        uintptr_t r = root_of(by);
        h->depot = r >= 0x1000 ? T->net_id_of(r) : T->net_id_of(by);
        h->obj = T->net_id_of(to);
        h->to_pid = pid_of_soldier(h->obj);
    } else {
        h->pid = pid_of_soldier(T->net_id_of(by));
        if (kind == HEAL_MEDPACK) {
            h->obj = T->net_id_of(to);
            h->to_pid = pid_of_soldier(h->obj);
        } else {
            h->obj = nid_of_armor(to);
        }
    }
    heal_line(h, 0, stamp_of(now));
}

/* Every tick: the visits with no heal for HEAL_GAP_S end. */
static void heals_end_of_tick(void)
{
    if (!g_heals_n) return;
    double now = T->now_s();
    for (int i = 0; i < g_heals_n; ) {
        if (now - g_heals[i].last < HEAL_GAP_S) { i++; continue; }
        heal_line(&g_heals[i], 1, stamp_of(now));
        g_heals[i] = g_heals[--g_heals_n];
    }
}

/* BFSoldier::useMedPack, at the two heal calls (target_lnxded.c): the
 * medic's soldier and the soldier he heals (himself at the self-heal). */
REC_GAME_THREAD_ENTRY void recorder_on_medpack(uint32_t medic, uint32_t patient)
{
    heal_heard(HEAL_MEDPACK, medic, patient);
}

/* BFSoldier::useRepairPack, at the Armor::heal call on the closest wounded
 * hull: the engineer's soldier and that hull's Armor. */
REC_GAME_THREAD_ENTRY void recorder_on_repair(uint32_t engineer, uint32_t armor)
{
    heal_heard(HEAL_REPAIR, engineer, armor);
}

/* SupplyDepot::healSoldier 0x083239d0 and repairVehicle 0x08323ba0 are
 * called for every soldier and vehicle in a depot's reach, hurt or not:
 * wrapped (target_lnxded.c), the hit points read before and after the
 * call, and a heal only when they rose. Game thread, never nested. */
static float g_depot_hp;
static int g_depot_hp_ok;

static int object_hp(uint32_t obj, float *hp)
{
    ArmorFields a;
    if (obj < T->min_addr || !read_armor_at(find_armor(obj), &a) || !num_ok(&a.hitPoints, 1)) return 0;
    *hp = a.hitPoints;
    return 1;
}

REC_GAME_THREAD_ENTRY void recorder_on_depot_begin(uint32_t obj)
{
    g_depot_hp_ok = g_on && object_hp(obj, &g_depot_hp);
}

REC_GAME_THREAD_ENTRY void recorder_on_depot_end(uint32_t depot, uint32_t obj)
{
    float after;
    if (g_depot_hp_ok && object_hp(obj, &after) && after > g_depot_hp + 0.001f)
        heal_heard(HEAL_DEPOT, depot, obj);
    g_depot_hp_ok = 0;
}
#endif

#if REC_TICK
/* GameServer::destroyObject(IObject*), through its vtable slot (it has no
 * direct caller): where every DestroyObjectEvent (0x06) is built, one per
 * connected client, from the object's net id. With no client there is no
 * event, and a server file went without the end of every object: an id
 * reused by the next object (a soldier on a dead weapon's grenade's id) read
 * as the old one to the viewer. The record is made here once the server has
 * destroyed it; with a client connected the event came first and this copy
 * is dropped as one of its fan-out. It returns 1 when it destroyed. */
static uint32_t g_orig_destroy;

REC_GAME_THREAD_ENTRY uint32_t recorder_destroy_object(void *self, uint32_t obj)
{
    /* The id before the object goes: its networkable, as the server reads it. */
    uint32_t nid = g_on && obj >= T->min_addr ? T->net_id_of(obj) : 0;
    uint32_t r = ((uint32_t (*)(void *, uint32_t))(uintptr_t)g_orig_destroy)(self, obj);
    if (r && nid) {
        /* A DestroyObjectEvent's payload: the u16 net id. */
        uint8_t buf[160];
        memset(buf, 0, sizeof(buf));
        buf[0] = (uint8_t)nid;
        buf[1] = (uint8_t)(nid >> 8);
        double now = T->now_s();
        record_event(0x06, buf, 2, now, stamp_of(now));
    }
    return r;
}

/* Point GameServer's destroyObject slot at recorder_destroy_object, unless
 * the slot holds something other than the function the target names. */
static void install_destroy_hook(void)
{
    if (!T->gs_destroy_slot) return;
    uint32_t have = 0;
    if (!T->safe_read(&have, 4, T->gs_destroy_slot) || have != T->gs_destroy_fn) {
        fprintf(stderr, "recorder: destroyObject slot %08x holds %08x, not %08x: no destroy hook\n",
                T->gs_destroy_slot, have, T->gs_destroy_fn);
        return;
    }
    g_orig_destroy = have;
    uint32_t mine = (uint32_t)(uintptr_t)recorder_destroy_object;
    if (!T->patch_write(T->gs_destroy_slot, &mine, 4)) {
        fprintf(stderr, "recorder: could not patch the destroyObject slot\n");
        return;
    }
    fprintf(stderr, "recorder: destroy hook in GameServer::destroyObject's slot %08x\n", T->gs_destroy_slot);
}
#endif

/* One event as its `e` record, under the client recorder's event and field
 * names. `p` is the payload (the event past its 12-byte header) in the
 * caller's zeroed 160-byte buffer, so a read past the event's own size
 * sees zeros. A type with no case below is not written. Where the
 * server's class (bf1942_lnxded's symbols) and bf42plus's header name an
 * event differently, the case gives both. `id` is the player or the net id
 * the event is about, for held_take_locked. */
static void emit_event_json(int type, const uint8_t *p, size_t size, double now, double t)
{
    char line[2048];   /* a tally's ten named rows; held lines are short */
    char name[80];
    uint32_t id = 0;

/* Little-endian reads at a payload offset. */
#define U8(at) ((uint8_t)p[at])
#define U16(at) ((uint16_t)(p[at] | (p[(at) + 1] << 8)))
#define U32(at) ((uint32_t)(p[at] | (p[(at) + 1] << 8) | (p[(at) + 2] << 16) | ((uint32_t)p[(at) + 3] << 24)))
#define I32(at) ((int32_t)U32(at))
#define F32(at) ({ uint32_t _v = U32(at); float _f; memcpy(&_f, &_v, 4); _f; })

    switch (type) {
        case 0x08: {  /* CreatePlayerEvent */
            /* A player made (GameServer::createPlayer 0x08130d60), and
             * every player once in a joining client's database
             * (sendDatabase 0x08134400). Payload: team 0, spawn group 1,
             * name[32] 3, player id 35, then four u16 net ids from 36 (the
             * player's own, his controlled object's, his camera's, his
             * kit's) and the ai flag 44. */
            memcpy(name, p + 3, 32); name[32] = 0;
            char esc[200]; json_escape(name, esc, sizeof(esc));
            snprintf(line, sizeof(line),
                "{\"k\":\"e\",\"t\":%.3f,\"e\":\"createPlayer\",\"pid\":%u,"
                "\"name\":\"%s\",\"team\":%u,\"ai\":%u,\"netId\":%u,\"vehNetId\":%u"
                ",\"camNetId\":%u,\"kitNetId\":%u}",
                t, U8(35), esc, U8(0), U8(44), U16(36), U16(38), U16(40), U16(42));
            id = U8(35);
            /* Watch the kit: the viewer needs its o record. */
            kit_watch_add(U16(42));
            said_player_begins(U8(35), name);
            break;
        }
        case 0x0c:  /* DestroyPlayerEvent: a player left
                     * (GameServer::destroyPlayer 0x08133e80). u8 player id */
            snprintf(line, sizeof(line),
                "{\"k\":\"e\",\"t\":%.3f,\"e\":\"destroyPlayer\",\"pid\":%u}", t, U8(0));
            id = U8(0);
            said_player_ends(U8(0), 0);
            who_set(U8(0), 0, 0);
            break;
        case 0x39:  /* SetTeamEvent: a player changed sides (GameServer::setTeam
                     * 0x08131800), and each player's side in a joining
                     * client's database. u8 player id, u8 team */
            snprintf(line, sizeof(line),
                "{\"k\":\"e\",\"t\":%.3f,\"e\":\"setTeam\",\"pid\":%u,\"team\":%u}",
                t, U8(0), U8(1));
            id = U8(0);
            break;
        case 0x2a: {  /* ScoreMsgEvent: kills name the weapon */
            /* Something a player is scored for (GameServer::handleScore
             * 0x0814ac90; the two spawn paths and a join's database build
             * it too). Kinds, as bf42plus's ScoreEventID names them: 0 flag
             * capture, 1 attack, 2 defence, 3 kill, 4 death, 5 death
             * without a message, 6 team kill, 7 spawned, 8 objective,
             * 9 objective team kill. */
            /* The server's object is packed: kind +0xc, player +0x10, victim
             * +0x11, weapon +0x12, body part +0x16 (ScoreMsgEvent::serialize
             * 0x0811c8d0) -- payload 0, 4, 5, 6, 10, not the client
             * struct's 8 and 12. */
            /* Victim, weapon and body part (one byte) are only serialized
             * for a kill or a team kill (kinds 3 and 6); for the others the
             * object holds whatever was there, so they are left out. */
            int kind = I32(0);
            if (kind == 3 || kind == 6) {
                uint32_t wid = U32(6);
                template_name_by_id(wid, name, sizeof(name));
                char esc[128]; json_escape(name, esc, sizeof(esc));
                snprintf(line, sizeof(line),
                    "{\"k\":\"e\",\"t\":%.3f,\"e\":\"score\",\"kind\":%d,\"pid\":%u"
                    ",\"victim\":%u,\"weapon\":%d,\"bodypart\":%u,\"weaponName\":\"%s\"}",
                    t, kind, U8(4), U8(5), (int32_t)wid, U8(10), esc);
            } else {
                snprintf(line, sizeof(line),
                    "{\"k\":\"e\",\"t\":%.3f,\"e\":\"score\",\"kind\":%d,\"pid\":%u}",
                    t, kind, U8(4));
            }
            break;
        }
        case 0x28: {  /* ChatFragmentEvent */
            /* A chat line goes out in pieces of up to 15 characters
             * (StringManager::updateSendStream 0x0815d3c0 makes them), one
             * record each, under the client recorder's field names. The
             * server's object has bf42plus's struct's offsets
             * (ChatFragmentEvent's ctor 0x08120d30): first piece 0; no
             * sender is sent 1 (the server's own lines); the sender's side
             * only 2, which is the field bf42plus calls broadcast and
             * writes as `global` (of 233 lines in five client files, the 27
             * the chat box shows with a side's tag are the 27 with it set);
             * server message 3;
             * sender's player id 4 (i32, -1 none); the whole line's length
             * 8; this piece's 9; text[16] 10, zeroed past the piece by
             * on_event. A client is sent the sender and the line's length
             * with the first piece alone; the server's object has them on
             * every piece. `pid` is -1 where no sender is sent, as a client
             * has it. */
            memcpy(name, p + 10, 16); name[16] = 0;
            char esc[104]; json_escape(name, esc, sizeof(esc));
            snprintf(line, sizeof(line),
                "{\"k\":\"e\",\"t\":%.3f,\"e\":\"chat\",\"pid\":%d,\"first\":%u"
                ",\"global\":%u,\"server\":%u,\"total\":%u,\"text\":\"%s\"}",
                t, U8(1) ? -1 : (int)I32(4), U8(0), U8(2), U8(3), U8(8), esc);
            break;
        }
        case 0x3a:  /* RadioMessageEvent: a radio line a player sent
                     * (GameServer::radioMessage 0x0813a120). u16 message
                     * id 0, broadcast flag 2, u8 player id 3 */
            snprintf(line, sizeof(line),
                "{\"k\":\"e\",\"t\":%.3f,\"e\":\"radio\",\"pid\":%u,\"msg\":%u,\"global\":%u}",
                t, U8(3), U16(0), U8(2));
            break;
        case 0x0a:  /* SetVehicleEvent (bf42plus: EnterVehicle): a player took
                     * a seat (GameServer::enterVehicle 0x0814e860). u8 player
                     * id, u16 net id of the seat's own object: a hull's
                     * other seats have ids of their own */
            snprintf(line, sizeof(line),
                "{\"k\":\"e\",\"t\":%.3f,\"e\":\"enterVehicle\",\"pid\":%u,\"netId\":%u}",
                t, U8(0), U16(1));
            id = U8(0);
            break;
        case 0x0b:  /* ExitVehicleEvent (GameServer::exitVehicle 0x0814e2c0).
                     * u8 player id, u8 flag: 1 in the round-end teardown,
                     * and those are not written */
            if (!U8(1))
                snprintf(line, sizeof(line),
                    "{\"k\":\"e\",\"t\":%.3f,\"e\":\"exitVehicle\",\"pid\":%u}", t, U8(0));
            else
                line[0] = 0;
            id = U8(0);
            break;
        case 0x23:  /* PickupKitEvent */
            /* The server's HandlePickupEvent (GameServer::handlePickup
             * 0x0814a850): a player took a kit; every spawn sends one for
             * the kit he spawns with. u8 player id, u16 the kit's net id. */
            if (already_said(g_last_kit, U8(0), U16(1))) { kit_watch_add(U16(1)); line[0] = 0; break; }
            snprintf(line, sizeof(line),
                "{\"k\":\"e\",\"t\":%.3f,\"e\":\"pickupKit\",\"pid\":%u,\"netId\":%u}",
                t, U8(0), U16(1));
            id = U8(0);
            kit_watch_add(U16(1));
            break;
        case 0x06:  /* DestroyObjectEvent: a networked object's end (a wreck, a
                     * dropped kit, a soldier, a pool's rounds; ledger J-6),
                     * from the queue or from recorder_destroy_object. u16
                     * net id */
            snprintf(line, sizeof(line),
                "{\"k\":\"e\",\"t\":%.3f,\"e\":\"destroyObject\",\"netId\":%u}",
                t, U16(0));
            id = U16(0);
            pool_forget(U16(0));   /* a pool's first round gone: its weapon was released */
            said_object_ends(U16(0));   /* and no player's kit or object is that id now */
            break;
        case 0x09:  /* SetDefaultVehicleEvent (bf42plus: PlayerControlObject):
                     * the object a player now controls, his soldier at a
                     * spawn and the free camera at his death
                     * (GameServer::setDefaultVehicle 0x0814e1f0). u8 player
                     * id, u16 net id */
            if (already_said(g_last_control, U8(0), U16(1))) { line[0] = 0; break; }
            snprintf(line, sizeof(line),
                "{\"k\":\"e\",\"t\":%.3f,\"e\":\"control\",\"pid\":%u,\"netId\":%u}",
                t, U8(0), U16(1));
            id = U8(0);
            break;
        case 0x07: {  /* CreateObjectEvent */
            /* A networked object: each one standing, in a joining client's
             * database, and each made after it, such as a respawned
             * vehicle (GameServer::createObjectOnAllClients 0x08133a10). */
            /* The server's object (CreateObjectEvent::serialize 0x0811d360):
             * template id +0, net id +4, a has-transform flag +6, then the
             * position +7 and rotation +0x13 only when it is set. */
            template_name_by_id(U32(0), name, sizeof(name));
            char esc[128]; json_escape(name, esc, sizeof(esc));
            float at[6] = { F32(7), F32(11), F32(15), F32(19), F32(23), F32(27) };
            if (U8(6) && num_ok(at, 6))
                snprintf(line, sizeof(line),
                    "{\"k\":\"e\",\"t\":%.3f,\"e\":\"createObject\",\"tid\":%u,\"netId\":%u"
                    ",\"tmpl\":\"%s\",\"pos\":[%.2f,%.2f,%.2f],\"rot\":[%.2f,%.2f,%.2f]}",
                    t, U32(0), U16(4), esc, at[0], at[1], at[2], at[3], at[4], at[5]);
            else   /* no transform, or one that is not numbers */
                snprintf(line, sizeof(line),
                    "{\"k\":\"e\",\"t\":%.3f,\"e\":\"createObject\",\"tid\":%u,\"netId\":%u"
                    ",\"tmpl\":\"%s\"}", t, U32(0), U16(4), esc);
            id = U16(4);
            break;
        }
        case 0x05: {  /* CreateMultipleObjectsEvent: a weapon's projectile pool */
            /* The server's object (GameEventManager::createMultipleObjects
             * 0x0812d510, CreateMultipleObjectsEvent::serialize 0x0811d500):
             * template id +0, first net id +4 (u16), count +6 (i32; 4 bits
             * on the wire) -- the client's layout. */
            uint32_t tid = U32(0);
            template_name_by_id(tid, name, sizeof(name));
            char esc[128]; json_escape(name, esc, sizeof(esc));
            snprintf(line, sizeof(line),
                "{\"k\":\"e\",\"t\":%.3f,\"e\":\"projPool\",\"tid\":%u,\"tmpl\":\"%s\""
                ",\"netId\":%u,\"count\":%d}", t, tid, esc, U16(4), I32(6));
            id = U16(4);
            pool_heard(U16(4), tid, I32(6));
            break;
        }
        case 0x36: {  /* SetLevelEvent */
            /* Sent to a joining client (GameEventManager::sendLevelPath
             * 0x0812cc10, from GameServer::authentificationOk). char[64]
             * level path ("bf1942/levels/wake/"), then char[64] game-mode
             * file ("conquest.con"); the settings after them are not read. */
            char lvl[80], mode[80];
            memcpy(lvl, p, 64); lvl[64] = 0;
            memcpy(mode, p + 64, 64); mode[64] = 0;
            char e1[200], e2[200];   /* ASCII in practice; a high byte costs 6 */
            json_escape(lvl, e1, sizeof(e1));
            json_escape(mode, e2, sizeof(e2));
            snprintf(line, sizeof(line),
                "{\"k\":\"e\",\"t\":%.3f,\"e\":\"setLevel\",\"level\":\"%s\",\"mode\":\"%s\"}",
                t, e1, e2);
            break;
        }
        case 0x24:  /* GameStatusEvent */
            /* The round changed state (GameServer::setGameStatus
             * 0x08132b20), and the state as it stands in a joining client's
             * database. u8 status: 1 playing, 2 end of round, 3 pre-game,
             * 4 paused, 5 end of map.
             *
             * At an end (2, 5) the record also names the round's result,
             * ScoreManager's winner (getWinner 0x08163950, +0x5c: 1 Axis,
             * 2 Allies, 0 a draw) and victory type (getVictoryType
             * 0x08163960, +0x5d: ledger ROUND-6). gameStatusPlaying sets
             * the winner before setGameStatus(2) and the victory type after
             * it (setWinner vt+0x54 at 0x081515ef, setGameStatus vt+0x78 at
             * 0x081515fc, then setVictoryType vt+0x5c at 0x0815162f and
             * 0x0815188c), so in tick mode a 2 is finished at the end of the
             * tick it came in (status_end_of_tick), stamped when it came. A
             * 5 is written now: it is put on disk at once (below), and the
             * round's result was set ticks before it. */
#if REC_STAGE3
            if ((U8(0) == 2 || U8(0) == 5) && T->sm_winner_off) {
#if REC_TICK
                if (U8(0) == 2) {
                    g_status_due = 1;
                    g_status_t = t;
                    return;
                }
#endif
                status_line(line, sizeof(line), t, U8(0));
                break;
            }
#endif
            snprintf(line, sizeof(line),
                "{\"k\":\"e\",\"t\":%.3f,\"e\":\"gameStatus\",\"status\":%u}", t, U8(0));
            break;
        case 0x34:  /* DataBaseCompleteEvent: the end of a joining client's
                     * database (GameServer::sendDatabase 0x08134400) */
            snprintf(line, sizeof(line), "{\"k\":\"e\",\"t\":%.3f,\"e\":\"dbComplete\"}", t);
            break;
        case 0x16: {  /* GameRulesEvent */
            /* At a join, at every pre-game and whenever a rule's setter
             * runs (setTimeLimit, setExternalViews, ...). u8 external
             * views 0, u8 nose cam 1, f32 soldier friendly fire 2, f32
             * ticket ratio 6, u32 time limit 10 (0 none), u32 world time
             * 14, u8 crosshair centre point 18. Not written when a ratio is
             * not a number. */
            float ratio[2] = { F32(2), F32(6) };
            if (!num_ok(ratio, 2)) { line[0] = 0; break; }
            snprintf(line, sizeof(line),
                "{\"k\":\"e\",\"t\":%.3f,\"e\":\"gameRules\",\"extViews\":%u,\"noseCam\":%u"
                ",\"soldierFF\":%.3f,\"ticketRatio\":%.3f,\"timeLimit\":%u,\"worldTime\":%u"
                ",\"crosshair\":%u}",
                t, U8(0), U8(1), ratio[0], ratio[1], U32(10), U32(14), U8(18));
            break;
        }
        case 0x29:  /* TimerSyncEvent, every 10 s: the world clock */
            snprintf(line, sizeof(line),
                "{\"k\":\"e\",\"t\":%.3f,\"e\":\"clock\",\"timeLimit\":%u,\"worldTime\":%u}",
                t, U32(0), U32(4));
            break;
        case 0x04: {  /* SimulationEvent: the join's world time */
            /* Once a join, in answer to the client's DatabaseCompleteAck
             * (GameServer::sendSimulationMsg 0x081349a0). u8 running, f32
             * world time: the round clock, 0 at pre-game. Not written when
             * the time is not a number. */
            float world = F32(1);
            if (!num_ok(&world, 1)) { line[0] = 0; break; }
            snprintf(line, sizeof(line),
                "{\"k\":\"e\",\"t\":%.3f,\"e\":\"simStart\",\"running\":%u,\"worldTime\":%.3f}",
                t, U8(0), world);
            break;
        }
        case 0x1a: {  /* ServerInfoEvent */
            /* The first event of a join (the handshake in
             * GameServer::processReceivedPackets 0x08137ba0, ledger J-1).
             * Three {char[16], u8 length}: map id 0, mod 17, game id 34. */
            char m1[24], m2[24], m3[24];
            memcpy(m1, p, 16); m1[16] = 0;
            memcpy(m2, p + 17, 16); m2[16] = 0;
            memcpy(m3, p + 34, 16); m3[16] = 0;
            char e1[104], e2[104], e3[104];
            json_escape(m1, e1, sizeof(e1));
            json_escape(m2, e2, sizeof(e2));
            json_escape(m3, e3, sizeof(e3));
            snprintf(line, sizeof(line),
                "{\"k\":\"e\",\"t\":%.3f,\"e\":\"serverInfo\",\"mapId\":\"%s\",\"mod\":\"%s\",\"gameId\":\"%s\"}",
                t, e1, e2, e3);
            break;
        }
        case 0x1b: {  /* ServerInfoEvent2: the server's name */
            /* The same handshake's second event. char[32], u8 length. */
            memcpy(name, p, 32); name[32] = 0;
            char esc[200]; json_escape(name, esc, sizeof(esc));
            snprintf(line, sizeof(line),
                "{\"k\":\"e\",\"t\":%.3f,\"e\":\"serverName\",\"name\":\"%s\"}", t, esc);
            break;
        }
        case 0x14: {  /* ChallengeEvent: the mod and pack */
            /* The handshake's third: the client answers with a hash of its
             * exe and objects.rfa. char[10] challenge 0 (not written),
             * char[16] mod 10, u8 length 26, i32 expansion pack id 27
             * (-1 vanilla). */
            char m1[20];
            memcpy(m1, p + 10, 16); m1[16] = 0;
            char esc[104]; json_escape(m1, esc, sizeof(esc));
            snprintf(line, sizeof(line),
                "{\"k\":\"e\",\"t\":%.3f,\"e\":\"challenge\",\"mod\":\"%s\",\"xpack\":%d}",
                t, esc, I32(27));
            break;
        }
        /* From here, events the client recorder (bf42plus replay.cpp
         * decodeEvent and its BF_* cases) writes, under its record and field
         * names, so the viewer reads a server file's copy as a client's. The
         * server's in-memory layouts were read from each class's serialize
         * (ledger NET-20); they are the client's. */
        case 0x30: case 0x31: case 0x32: {
            /* StatsKills / StatsShots / StatsHits: one player's round tally
             * by template at the round's end, ten rows an event
             * (GameServer::sendPlayerStats 0x081534b0, through
             * sendGameEventToAll for every player, bots too: NET-18).
             * u8 rows-1 0, u8 player id 1, u32[10] template ids 2, u16[10]
             * counts 42; the rows past the count are the last player's,
             * left on the stack, and are not read. */
            static const char *stats[] = { "destroyed", "fired", "hit" };
            int rows = U8(0) + 1;
            if (rows > 10) rows = 10;
            int at = snprintf(line, sizeof(line),
                "{\"k\":\"e\",\"t\":%.3f,\"e\":\"roundStats\",\"stat\":\"%s\",\"pid\":%u,\"rows\":[",
                t, stats[type - 0x30], U8(1));
            for (int i = 0; i < rows && at > 0 && at < (int)sizeof(line); i++) {
                uint32_t tid = U32(2 + 4 * i);
                template_name_by_id(tid, name, sizeof(name));
                char esc[128]; json_escape(name, esc, sizeof(esc));
                at += snprintf(line + at, sizeof(line) - (size_t)at, "%s{\"tid\":%u,\"tmpl\":\"%s\",\"n\":%u}",
                               i ? "," : "", tid, esc, U16(42 + 2 * i));
            }
            if (at > 0 && at < (int)sizeof(line) - 3) memcpy(line + at, "]}", 3);
            else line[0] = 0;   /* cannot happen at this size; never half a line */
            break;
        }
        case 0x3c:  /* HitFromPosEvent: u8 sector 0 (0 ahead, 4 behind, 1-3
                     * the victim's right, HFD-3), u8 strength 1 (255 x
                     * damage / max hit points, at most 0.75 of it, HFD-2).
                     * From the queue (one connection's, no player named),
                     * or from recorder_on_hit_from with the player's id at
                     * 2. */
            if (size >= 4)
                snprintf(line, sizeof(line),
                    "{\"k\":\"e\",\"t\":%.3f,\"e\":\"hitFrom\",\"pid\":%u,\"dir\":%u,\"strength\":%u}",
                    t, U16(2), U8(0) & 7, U8(1));
            else
                snprintf(line, sizeof(line),
                    "{\"k\":\"e\",\"t\":%.3f,\"e\":\"hitFrom\",\"dir\":%u,\"strength\":%u}",
                    t, U8(0) & 7, U8(1));
            break;
        case 0x27:  /* SpecialGameEvent: u8 action, 0 a depot's refill
                     * (GameServer::triggerSpecialGameEvent 0x081591a0,
                     * NET-19). From the queue, or from recorder_on_special
                     * with the player's id at 1. */
            if (size >= 3)
                snprintf(line, sizeof(line),
                    "{\"k\":\"e\",\"t\":%.3f,\"e\":\"special\",\"action\":%u,\"pid\":%u}", t, U8(0), U16(1));
            else
                snprintf(line, sizeof(line),
                    "{\"k\":\"e\",\"t\":%.3f,\"e\":\"special\",\"action\":%u}", t, U8(0));
            break;
        case 0x17: {  /* WelcomeMsgEvent: i32 id 0, char[64] text 4, u32
                       * length 68 (serialize 0x0811f990 writes `length`
                       * bytes of the text). One per welcome line, to each
                       * joining client; held by its id. */
            uint32_t n = U32(68);
            if (n > 64) n = 64;
            char text[72];
            memcpy(text, p + 4, n); text[n] = 0;
            char esc[400]; json_escape(text, esc, sizeof(esc));
            snprintf(line, sizeof(line),
                "{\"k\":\"e\",\"t\":%.3f,\"e\":\"welcome\",\"id\":%d,\"text\":\"%s\"}", t, I32(0), esc);
            id = U32(0) & 0xffff;
            break;
        }
        case 0x12:  /* VoteEvent: u8 target 0 (a player id or a map-list
                     * index), u8 yes 1, u8 no 2 (unused), u8 votes required
                     * 3, u8 the voting player 4, f32 vote time 5, u32
                     * action 9 (4 bits), u32 type 13 (3 bits) (serialize
                     * 0x0811e8b0) */
            snprintf(line, sizeof(line),
                "{\"k\":\"e\",\"t\":%.3f,\"e\":\"vote\",\"action\":%u,\"type\":%u,\"pid\":%u"
                ",\"target\":%u,\"yes\":%u,\"required\":%u}",
                t, U32(9), U32(13), U8(4), U8(0), U8(1), U8(3));
            break;
        case 0x13: {  /* MapEvent: one map-rotation entry, to each joining
                       * client (GameServer::sendMapList 0x08134360). u8 add
                       * 0, u8 map length 1, u8 mod length 2, u8 game mode 3
                       * (1 CTF, 2 conquest, 3 TDM, 4 co-op, 5 objective),
                       * char[64] map 4, char[32] mod 68 (serialize
                       * 0x0811ec40). Held, one key an entry. */
            static const char *modes[] = { "", "ctf", "conquest", "tdm", "coop", "objective" };
            char m1[72], m2[40];
            memcpy(m1, p + 4, 64); m1[64] = 0;
            memcpy(m2, p + 68, 32); m2[32] = 0;
            char e1[400], e2[200];
            json_escape(m1, e1, sizeof(e1));
            json_escape(m2, e2, sizeof(e2));
            uint8_t mode = U8(3);
            snprintf(line, sizeof(line),
                "{\"k\":\"e\",\"t\":%.3f,\"e\":\"mapList\",\"add\":%u,\"map\":\"%s\",\"mode\":\"%s\",\"mod\":\"%s\"}",
                t, U8(0), e1, mode < 6 ? modes[mode] : "", e2);
            /* The held key: the entry, not its arrival (FNV-1a of what it says). */
            uint32_t h = 2166136261u;
            for (const char *c = strstr(line, "\"add\""); c && *c; c++) h = (h ^ (uint8_t)*c) * 16777619u;
            id = (h ^ (h >> 16)) & 0xffff;
            break;
        }
        case 0x37: {  /* SessionIdEvent: char[64], the server's prefix
                       * (empty) and `_ClientID_<connection>`, to a joining
                       * client (serialize 0x0811da60) */
            char s[72];
            memcpy(s, p, 64); s[64] = 0;
            char esc[400]; json_escape(s, esc, sizeof(esc));
            snprintf(line, sizeof(line),
                "{\"k\":\"e\",\"t\":%.3f,\"e\":\"sessionId\",\"id\":\"%s\"}", t, esc);
            break;
        }
        case 0x1e:  /* FlagHolderEvent (serialize 0x0811e2b0): bool 0, 1
                     * when the player took a flag and 0 when he let it go,
                     * u8 player id 1. GameServer::handlePickup 0x0814a850
                     * and handleDrop 0x0814ab90 build it for a Flag (class
                     * 0x949a) and add it to each connection; with no client
                     * nobody is sent it, and the sampler writes the same
                     * record from BFPlayer's carrier byte (sample_players,
                     * ledger CTF-2, CTF-3). */
            snprintf(line, sizeof(line),
                "{\"k\":\"e\",\"t\":%.3f,\"e\":\"flagHolder\",\"flag\":%u,\"pid\":%u}",
                t, U8(0) ? 1u : 0u, U8(1));
            break;
        case 0x0e:    /* SetTempCameraEvent: u16 0 (serialize 0x0811cf40) */
        case 0x25:   /* ControlPointCapturedEvent: u8 0, u8 1 (0x0811dc80) */
        case 0x3b: {  /* TriggerObjectSpawnerEvent: u32 0, 8 bits of it sent (0x0811e650) */
            /* Not named by the client recorder either: written as its
             * catch-all `raw` record, `size` the event's with its header and
             * `raw` the payload in hex. */
            static const char hex[] = "0123456789abcdef";
            char hx[2 * 8 + 1];
            size_t n = size > 8 ? 8 : size, o = 0;
            for (size_t i = 0; i < n; i++) { hx[o++] = hex[p[i] >> 4]; hx[o++] = hex[p[i] & 15]; }
            hx[o] = 0;
            snprintf(line, sizeof(line),
                "{\"k\":\"e\",\"t\":%.3f,\"e\":\"raw\",\"type\":%d,\"size\":%u,\"raw\":\"%s\"}",
                t, type, (unsigned)(size + 12), hx);
            break;
        }
        default:  /* sized in on_event, not decoded here */
            line[0] = 0;
            break;
    }
#undef U8
#undef U16
#undef U32
#undef I32
#undef F32

    if (!line[0]) return;

    emit_line(line, type, id);
    if (type == 0x28 && !g_chat_hooked) {
        T->rec_lock();
        chat_piece_locked(p, now, t);
        T->rec_unlock();
    }
    /* ENDMAP: the server restarts its process for the next map without
     * running exit handlers (each round of a lab run is a new process), so
     * what the round wrote is put on disk now, not at the writer's next
     * wake-up. Once a map, on the game thread. */
    if (type == 0x24 && p[0] == 5) out_sync();
}

/* --- the fire detour (game thread) --------------------------------------------- */

/* FireArms::fireBarrel(IPlayer*, Mat4&, int) 0x0828aba0: the twin of the
 * client hook's Fire commit site (bf42plus 0x0053DCB1). Every round any
 * player or bot fires leaves through it -- on the server, every bot's shots,
 * not only what one client had live. The record is the client's `f` line:
 * the weapon's template, its root's net id, the firing player's id, and the
 * Mat4 the round left along (rows a, b, c are the X, Y, Z axes; a round
 * leaves along +Z). */
/* One f record. `fake`: a round the AI rolled instead of firing (see
 * recorder_on_fake_fire): no projectile, the hit is statistical, and the
 * transform is the launch matrix rather than the barrel's. */
static void write_fire(uint32_t fire_arms, uint32_t player, uint32_t mat4_addr, int fake)
{
    uint32_t tmpl = read_u32(fire_arms + T->obj_tmpl_off);
    char name[96];
    T->read_template_name(tmpl, name, sizeof(name));

    /* Two calls through the table: on lnxded the server's own getBFPlayer
     * and getRootParent, on w32ded the target's stand-ins for them. This is
     * the game thread, in the engine's own fire path. */
    int pid = -1;
    if (player >= 0x1000) {
        uint32_t bf = ((uint32_t (*)(uint32_t))T->get_bf_player_addr)(player);
        if (bf >= 0x1000) pid = (int)(read_u32(bf + T->bf_id_off) & 0xffff);
    }

    int root_nid = -1;
    uint32_t root = ((uint32_t (*)(uint32_t))T->get_root_parent_addr)(fire_arms);
    if (root >= 0x1000) root_nid = (int)T->net_id_of(root);

    Mat4 m;
    if (!rd(&m, sizeof(m), mat4_addr) || !num_ok(m.p, 3) || !num_ok(m.c, 3)) return;

    char esc[112]; json_escape(name, esc, sizeof(esc));
#if REC_FIRE_INDEX
    /* The input index the round's draw reads (fireBarrel calls
     * getCurrentInputIndex at 0x0828b846; at its entry it already holds the
     * value: simulatePlayerUpdate set it before the player's tick ran). */
    char gi[24] = "";
    if (T->game_ptr_addr) {
        uint32_t game = read_u32(T->game_ptr_addr);
        if (game >= 0x1000) snprintf(gi, sizeof(gi), ",\"gi\":%d", (int)read_u32(game + T->game_input_index_off));
    }
    char line[768];
    snprintf(line, sizeof(line),
        "{\"k\":\"f\",\"t\":%.3f,\"id\":%d,\"pid\":%d,\"w\":\"%s\""
        ",\"p\":[%.4f,%.4f,%.4f],\"d\":[%.7f,%.7f,%.7f],\"ra\":[%.7f,%.7f,%.7f],\"rb\":[%.7f,%.7f,%.7f]%s%s}",
        T->now_s() - g_t0, root_nid, pid, esc,
        m.p[0], m.p[1], m.p[2], m.c[0], m.c[1], m.c[2], m.a[0], m.a[1], m.a[2], m.b[0], m.b[1], m.b[2],
        gi, fake ? ",\"fake\":1" : "");
#else
    char line[512];
    snprintf(line, sizeof(line),
        "{\"k\":\"f\",\"t\":%.3f,\"id\":%d,\"pid\":%d,\"w\":\"%s\""
        ",\"p\":[%.2f,%.2f,%.2f],\"d\":[%.3f,%.3f,%.3f]%s}",
        T->now_s() - g_t0, root_nid, pid, esc,
        m.p[0], m.p[1], m.p[2], m.c[0], m.c[1], m.c[2], fake ? ",\"fake\":1" : "");
#endif
    write_line(line);
    g_fire_written++;
}

/* The fireBarrel stub's callback, with fireBarrel's own arguments: the
 * FireArms (this), the IPlayer* (may be null: pid -1) and the Mat4&. */
REC_GAME_THREAD_ENTRY void recorder_on_fire(uint32_t fire_arms, uint32_t player, uint32_t mat4_addr)
{
    g_fire_calls++;
    if (!file_is_open() || fire_arms < 0x1000 || mat4_addr < 0x1000) return;
    write_fire(fire_arms, player, mat4_addr, 0);
}

/* FireArms::Fire past its fakeFire test (0x0828a217): every round, real or
 * fake, passes here once. Real rounds already went through fireBarrel, so
 * only the fake ones are written here. A bot shooting a bot that no human is
 * near fires fake: the timer, recoil, heat and ammo run, but no projectile
 * is made and the AI rolls the hit (EntryInfoWrapper::execute 0x08617f30
 * sets it through setFakeFire 0x0828e310). Most of a bots-only round's
 * small-arms fire is fake. */
REC_GAME_THREAD_ENTRY void recorder_on_fake_fire(uint32_t fire_arms, uint32_t player, uint32_t mat4_addr)
{
    if (!file_is_open() || fire_arms < 0x1000 || mat4_addr < 0x1000 || !T->fa_fake_off) return;
    uint8_t fake = 0;
    if (!rd(&fake, 1, fire_arms + T->fa_fake_off) || !fake) return;
    g_fire_calls++;
    write_fire(fire_arms, player, mat4_addr, 1);
}

/* --- hits and impacts (game thread) ---------------------------------------- */

/* A stat id's template name, ready for a JSON string, or "" (the record then
 * leaves tmpl out). Hits and impacts name the same few weapons over and over,
 * and outside a sample each read is a syscall: names are cached by id, for
 * the file (reset_file_state empties it). Game thread only. */
#define STAT_NAMES 256
static struct { uint32_t tid; char esc[72]; } g_stat_names[STAT_NAMES];

static const char *stat_name(uint32_t tid)
{
    if (tid == 0 || tid > 0x00ffffff) return "";
    unsigned slot = (tid * 0x9e3779b1u) >> 24;
    if (g_stat_names[slot].tid != tid) {
        char raw[64];
        template_name_by_id(tid, raw, sizeof(raw));
        json_escape(raw, g_stat_names[slot].esc, sizeof(g_stat_names[slot].esc));
        g_stat_names[slot].tid = tid;
    }
    return g_stat_names[slot].esc;
}

/* `,"tmpl":"<name>"` for a known stat id, else nothing. */
static void tmpl_field(char *out, size_t cap, uint32_t tid)
{
    const char *name = stat_name(tid);
    if (name[0]) snprintf(out, cap, ",\"tmpl\":\"%s\"", name);
    else out[0] = 0;
}

/* addBulletsGivingDamage calls since the innermost open impact began
 * (recorder_on_impact_begin saves and zeroes it, _end reads and restores
 * it): the impact's dmg. Counted whether or not hg lines are written. */
static int g_hit_credits;
static volatile int g_hits_written, g_impacts_written;

/* BFPlayer::addBulletsGivingDamage(unsigned) 0x08054910 (ledger IMP-11):
 * the accuracy table's "hit". GameServer::giveDamage calls it for a direct
 * projectile hit on a side's object (XHIT-4), handleExplosion once per blast
 * that hurt an enemy (HP-9b). `bf` is the BFPlayer, `tid` the stat id. */
REC_GAME_THREAD_ENTRY void recorder_on_hit(uint32_t bf, uint32_t tid)
{
    g_hit_credits++;
    if (!g_rec_hits || !file_is_open() || bf < 0x1000) return;
    int pid = (int)(read_u32(bf + T->bf_id_off) & 0xffff);
    char tm[96];
    tmpl_field(tm, sizeof(tm), tid);
    char line[192];
    snprintf(line, sizeof(line), "{\"k\":\"hg\",\"t\":%.3f,\"pid\":%d,\"tid\":%u%s}",
             T->now_s() - g_t0, pid, tid, tm);
    write_line(line);
    g_hits_written++;
}

/* One open GameServer::handleCollisionForProjectile call: what its i line
 * says, read at entry (the round may be reset or moved inside the call), and
 * the hit count it saved. Nested calls get their own slot. */
#define IMPACT_DEPTH 4
typedef struct { int live, pid, obj; uint32_t tid; float o[3], p[3]; } Impact;
static Impact g_impacts[IMPACT_DEPTH];
static int g_impact_depth;
static int g_impact_saved[IMPACT_DEPTH];

/* handleCollisionForProjectile(projectile, other, normal, velocity, contact,
 * int, int) 0x08153ba0 (ledger IMP-9), at entry. Reads what game.drawDebug
 * stores: the fire origin (Projectile+0x134, HFD-4) and contact + the
 * round's absolute position (its vtable +0x38, the same call the engine
 * makes), the owner's player id (+0x108) and stat id (+0x140), and the hit
 * object's root's net id (none: terrain, -1). The fields come from the
 * round's root, as the engine's do; a round is a root. */
REC_GAME_THREAD_ENTRY void recorder_on_impact_begin(uint32_t proj, uint32_t other, uint32_t contact)
{
    int d = g_impact_depth++;
    if (d >= IMPACT_DEPTH) return;
    g_impact_saved[d] = g_hit_credits;
    g_hit_credits = 0;
    Impact *im = &g_impacts[d];
    im->live = 0;
    if (!g_rec_impacts || !T->proj_stat_off || !file_is_open() || proj < 0x1000 || contact < 0x1000) return;
    uint32_t round = (uint32_t)root_of(proj);
    int32_t owner = (int32_t)read_u32(round + T->proj_owner_off);
    im->pid = owner >= 0 && owner < 0x10000 ? owner : -1;
    im->tid = read_u32(round + T->proj_stat_off);
    if (!rd(im->o, sizeof(im->o), round + T->proj_origin_off)) return;
    float c[3], at[3];
    if (!rd(c, sizeof(c), contact)) return;
    uint32_t vt = read_u32(proj);
    uint32_t fn = vt >= 0x1000 ? read_u32(vt + T->proj_pos_slot) : 0;
    if (fn < 0x1000 || (T->vt_call_ok && !T->vt_call_ok(fn))) return;
    uint32_t pos = ((uint32_t (REC_VTCALL *)(void *))fn)((void *)(uintptr_t)proj);
    if (pos < 0x1000 || !rd(at, sizeof(at), pos)) return;
    for (int k = 0; k < 3; k++) im->p[k] = c[k] + at[k];
    if (!num_ok(im->o, 3) || !num_ok(im->p, 3)) return;
    im->obj = -1;
    if (other >= 0x1000) {
        uint32_t root = (uint32_t)root_of(other);
        uint32_t nid = root >= 0x1000 ? T->net_id_of(root) : 0;
        if (nid) im->obj = (int)nid;
    }
    im->live = 1;
}

/* The same call, on its way out: its i line, dmg 1 when a hit was credited
 * inside it (a direct hit through giveDamage, or the round's own blast
 * through handleExplosion), and the outer call's count restored. */
REC_GAME_THREAD_ENTRY void recorder_on_impact_end(void)
{
    if (g_impact_depth <= 0) return;
    int d = --g_impact_depth;
    if (d >= IMPACT_DEPTH) return;
    int credits = g_hit_credits;
    g_hit_credits = g_impact_saved[d] + credits;
    Impact *im = &g_impacts[d];
    if (!im->live || !file_is_open()) return;
    im->live = 0;
    char tm[96];
    tmpl_field(tm, sizeof(tm), im->tid);
    char line[384], *o = line;
    o += snprintf(o, 96, "{\"k\":\"i\",\"t\":%.3f,\"pid\":%d,\"tid\":%u", T->now_s() - g_t0, im->pid, im->tid);
    o += snprintf(o, 96, "%s,\"o\":[", tm);
    for (int k = 0; k < 3; k++) { if (k) *o++ = ','; o = put_f(o, im->o[k], 2); }
    memcpy(o, "],\"p\":[", 7);
    o += 7;
    for (int k = 0; k < 3; k++) { if (k) *o++ = ','; o = put_f(o, im->p[k], 2); }
    snprintf(o, 64, "],\"obj\":%d,\"dmg\":%d}", im->obj, credits > 0);
    write_line(line);
    g_impacts_written++;
}

#endif /* REC_STAGE3 */

/* --- control points and projectiles ---------------------------------------- */

#if REC_STAGE3

/* A control point, keyed by the registered map's key like the client
 * recorder's getID: [cp] on first sight with its name, template, place and
 * team, then a line per team change (the client's `cp` records). The team is
 * ControlPoint+0x174 (ControlPoint::setTeam 0x08284490; the networkable
 * replicates that field, ControlPointNetworkable::updateStateMask
 * 0x08226cb0), the name the template's controlPointName (+0x1e4, the
 * console setter at 0x08309c90). */
#define MAX_CPS 64

/* A point's capture timers, the law's own (AI-100), which no client is sent
 * (NET-16): `cpt` on first sight and on change. A change of the state or
 * the getting team is written in the sample it is seen (a change of side
 * always comes with one of the state); a timer
 * running down is written at most every CPT_GAP seconds, to the hundredth,
 * so a 10 s take is some 40 lines. The template's two times ride on the
 * first row a file writes for a point, so a reader has the timers' full
 * values without the level. */
#define CPT_GAP 0.25

typedef struct {
    uint32_t key; int team;
    int cpt;                    /* a cpt row written this file */
    int state, by, get, lose;   /* what it said: timers in hundredths */
    double at;                  /* when */
} CpTracked;
static CpTracked g_cps[MAX_CPS];
static int g_cps_n;

static int hundredths(float v) { return (int)(v >= 0 ? v * 100.0f + 0.5f : v * 100.0f - 0.5f); }

static void sample_cpt(uint32_t obj, CpTracked *c)
{
    if (!T->cp_state_off) return;
    float tm[2];   /* +lose, +get: two floats side by side */
    if (!rd(&tm[0], 4, obj + T->cp_lose_off) || !rd(&tm[1], 4, obj + T->cp_get_off)) return;
    if (!num_ok(tm, 2)) return;
    int state = (int)read_u32(obj + T->cp_state_off);
    int by = (int)read_u32(obj + T->cp_getting_off);
    int lose = hundredths(tm[0]), get = hundredths(tm[1]);
    int moved = !c->cpt || state != c->state || by != c->by;
    if (!moved) {
        if (get == c->get && lose == c->lose) return;
        if (g_t - c->at < CPT_GAP) return;
    }
    char full[80] = "";
    if (!c->cpt) {
        uint32_t tmpl = read_u32(obj + T->cp_tmpl_off);
        float ft[2];
        if (tmpl >= 0x1000 && rd(&ft[0], 4, tmpl + T->cpt_get_off) && rd(&ft[1], 4, tmpl + T->cpt_lose_off)
            && num_ok(ft, 2))
            snprintf(full, sizeof(full), ",\"timeToGet\":%.2f,\"timeToLose\":%.2f", ft[0], ft[1]);
    }
    c->cpt = 1; c->state = state; c->by = by; c->get = get; c->lose = lose; c->at = g_t;
    char line[200];
    snprintf(line, sizeof(line),
        "{\"k\":\"cpt\",\"t\":%.3f,\"id\":%u,\"state\":%d,\"by\":%d,\"get\":%.2f,\"lose\":%.2f%s}",
        g_t, c->key, state, by, tm[1], tm[0], full);
    write_line(line);
}

static void sample_cp(uint32_t obj, uint32_t key)
{
    int team = (int)read_u32(obj + T->cp_team_off);
    for (int i = 0; i < g_cps_n; i++) {
        if (g_cps[i].key != key) continue;
        if (g_cps[i].team != team) {
            g_cps[i].team = team;
            char line[128];
            snprintf(line, sizeof(line), "{\"k\":\"cp\",\"t\":%.3f,\"id\":%u,\"team\":%d}", g_t, key, team);
            write_line(line);
        }
        sample_cpt(obj, &g_cps[i]);
        return;
    }
    if (g_cps_n >= MAX_CPS) return;
    CpTracked *c = &g_cps[g_cps_n++];
    memset(c, 0, sizeof(*c));
    c->key = key;
    c->team = team;
    uint32_t tmpl = read_u32(obj + T->obj_tmpl_off);
    char tname[128], raw[80], cname[200];
    tmpl_name_json(tmpl, tname, sizeof(tname));
    raw[0] = 0;
    if (tmpl >= 0x1000 && T->cpt_name_off) read_chars(read_u32(tmpl + T->cpt_name_off), raw, sizeof(raw));
    json_escape(raw, cname, sizeof(cname));
    Mat4 m;   /* a place not read, or not numbers, is left out */
    char pos[96] = "";
    if (rd(&m, sizeof(m), obj + T->obj_mat_off) && num_ok(m.p, 3))
        snprintf(pos, sizeof(pos), ",\"pos\":[%.2f,%.2f,%.2f]", m.p[0], m.p[1], m.p[2]);
    char line[640];
    snprintf(line, sizeof(line),
        "{\"k\":\"cp\",\"t\":%.3f,\"id\":%u,\"name\":\"%s\",\"tmpl\":\"%s\"%s,\"team\":%d}",
        g_t, key, cname, tname, pos, team);
    write_line(line);
    sample_cpt(obj, c);
}

/* Projectiles in flight: every Projectile root the map holds enabled (the
 * projectile map at om+0x128 holds only the mine-warning ones). A pooled
 * projectile is disabled between flights, so one key flies many times: `pn`
 * names a flight as it starts, `pj` places it each sample, `pd` ends it. */
#define MAX_PROJ 1024

typedef struct { uint32_t key; uint32_t gen; } ProjTracked;
static ProjTracked g_proj[MAX_PROJ];
static int g_proj_n;

static void sample_projectile(uint32_t obj, uint32_t key)
{
    int i = 0;
    for (; i < g_proj_n; i++) if (g_proj[i].key == key) break;
    if (i == g_proj_n) {
        if (g_proj_n >= MAX_PROJ) return;
        g_proj[g_proj_n++].key = key;
        char tname[128], line[256];
        tmpl_name_json(read_u32(obj + T->obj_tmpl_off), tname, sizeof(tname));
        snprintf(line, sizeof(line), "{\"k\":\"pn\",\"t\":%.3f,\"o\":[[%u,\"%s\"]]}", g_t, key, tname);
        write_line(line);
    }
    g_proj[i].gen = g_gen;
    Mat4 m;
    if (!rd(&m, sizeof(m), obj + T->obj_mat_off) || !num_ok(m.p, 3)) return;
    char entry[96], *e = entry;
    *e++ = '['; e = put_u(e, key);
    for (int k = 0; k < 3; k++) { *e++ = ','; e = put_f(e, m.p[k], REC_FIRE_INDEX ? 4 : 2); }
    *e++ = ']'; *e = 0;
    acc_add(&g_acc_pj, entry);
}

/* After a sample's walk: a flight the walk did not see has ended (the
 * projectile is disabled or gone). One pd line names them all. */
static void projectiles_gone(void)
{
    char line[4096];
    size_t n = 0;
    int w = 0;
    for (int i = 0; i < g_proj_n; i++) {
        if (g_proj[i].gen == g_gen) { g_proj[w++] = g_proj[i]; continue; }
        if (!n) n = (size_t)snprintf(line, sizeof(line), "{\"k\":\"pd\",\"t\":%.3f,\"o\":[%u", g_t, g_proj[i].key);
        else if (n + 16 < sizeof(line)) n += (size_t)snprintf(line + n, sizeof(line) - n, ",%u", g_proj[i].key);
    }
    g_proj_n = w;
    if (n) { snprintf(line + n, sizeof(line) - n, "]}"); write_line(line); }
}

/* Projectile pools: the client's `projPool` (CreateMultipleObjectsEvent,
 * 0x05). A weapon whose projectile is networked -- grenades, mines,
 * charges, binoculars' spots, the PT boat's FloatingMineLauncher's
 * FloatingMine -- makes its rounds once, in its constructor
 * (FireArms::initProjectilePool 0x08287a80 -> GameServer::spawnMultipleObjects
 * 0x081324a0), and throws the same objects again and again. The server
 * builds the event there, one per connected client and never again (a
 * joining client's database carries the rounds as single createObjects,
 * not the pool; ledger J-5), so the hook sees it only while a client is
 * connected. The tick sample reads the same pool off the
 * weapon: the template at fa_proj_tmpl_off, the objects at fa_pool_off and
 * the count at fa_pool_count_off, and writes it with the event's fields.
 *
 * What a file has announced, by the pool's first net id (u16): a pool is
 * written once a file, by whichever sees it first. The hook always writes
 * (it is a new pool); the sample skips a pool its file has, either from its
 * own weapon or from the hook with the same template and count (fa 0,
 * adopted). A pool whose first id a destroyed weapon's pool had is another
 * weapon, so it is written. */
typedef struct { uint32_t fa, tid; int32_t count; uint32_t file; } PoolSeen;
static PoolSeen *g_pools;          /* 65536, by first net id */
static uint32_t g_pool_file = 1;   /* entries of another file are stale */
static int g_pools_due = 1;        /* live set: look at every weapon once */
static uint32_t g_pools_written;

/* The thread mode's sampler thread and the game thread's hook share it. */
#if REC_TICK
#define POOL_LOCK() ((void)0)
#define POOL_UNLOCK() ((void)0)
#else
#define POOL_LOCK() T->rec_lock()
#define POOL_UNLOCK() T->rec_unlock()
#endif

/* The hook's event: always written; noted for the sample to skip. */
static void pool_heard(uint32_t first, uint32_t tid, int32_t count)
{
    if (!g_pools || !first || first > 0xffff) return;
    POOL_LOCK();
    g_pools[first] = (PoolSeen){ 0, tid, count, g_pool_file };
    g_pools_written++;
    POOL_UNLOCK();
}

/* A destroyObject: if the id began a pool, the pool is gone (its weapon's
 * releaseProjectilePool destroys every round), and a pool on it again is a
 * new one. */
static void pool_forget(uint32_t first)
{
    if (!g_pools || !first || first > 0xffff) return;
    POOL_LOCK();
    g_pools[first].file = 0;
    POOL_UNLOCK();
}

/* One weapon (FireArms or HandFireArms, enabled or not: a carried kit's
 * weapons are disabled and keep their pools). */
static void sample_pool(uint32_t fa)
{
    if (!g_pools) return;
    uint32_t tmpl = read_u32(fa + T->fa_proj_tmpl_off);
    if (tmpl < T->min_tmpl_addr) return;
    uint32_t begin = read_u32(fa + T->fa_pool_off);
    uint32_t end = read_u32(fa + T->fa_pool_off + 4);
    int32_t count = (int32_t)read_u32(fa + T->fa_pool_count_off);
    /* No pool: a round nobody else is told about (bullets, shells), or a
     * spawnMultipleObjects that made nothing, which sends no event either.
     * initProjectilePool pushes exactly `count` objects. */
    if (begin < T->min_addr || end <= begin || count <= 0 || (end - begin) / 4 != (uint32_t)count) return;
    uint32_t obj = read_u32(begin);
    uint32_t first = obj >= T->min_addr ? T->net_id_of(obj) : 0;
    if (!first || first > 0xffff) return;
    uint32_t tid = read_u32(tmpl + T->tmpl_id_off);

    POOL_LOCK();
    PoolSeen *p = &g_pools[first];
    int known = p->file == g_pool_file && p->tid == tid && p->count == count
        && (p->fa == fa || p->fa == 0);
    if (!known) g_pools_written++;
    *p = (PoolSeen){ fa, tid, count, g_pool_file };
    POOL_UNLOCK();
    if (known) return;

    char tname[128], line[320];
    tmpl_name_json(tmpl, tname, sizeof(tname));
    snprintf(line, sizeof(line),
        "{\"k\":\"e\",\"t\":%.3f,\"e\":\"projPool\",\"tid\":%u,\"tmpl\":\"%s\",\"netId\":%u,\"count\":%d}",
        g_t, tid, tname, first, count);
    write_line(line);
}

/* A weapon, by exact vptr: FireArms or its one subclass HandFireArms.
 * Always 0 on a target whose table has no FireArms vtable (w32ded). */
static int is_fire_arms(uint32_t vptr)
{
    return T->vt_fire_arms && (vptr == T->vt_fire_arms || vptr == T->vt_hand_fire_arms);
}

#endif /* REC_STAGE3 */

/* --- one object of the world ------------------------------------------------- */

/* What a sample does with one registered object. Returns 1 when the object
 * is one the capture reads (a net id, or a class it samples without one):
 * the live set keeps only those in its per-tick list. */
static int visit_object(uint32_t key, uint32_t obj)
{
#if REC_STAGE3
    uint32_t flags = read_u32(obj + T->obj_flags_off);
    uint32_t nid = T->net_id_of(obj);
    uint32_t vptr = read_u32(obj);
    /* A watched kit is emitted however it is flagged: a carried kit sits
     * disabled in the map until dropped. */
    if (nid && kit_watch_pending(nid)) kit_watch_emit(obj, nid, key);
    /* Child bundles and engines carry no net id: they are sampled for their
     * parts regardless. Roots without one are skipped (the viewer has no id
     * space for them). */
    if (!(flags & FLAG_DISABLED) && (nid || !(flags & FLAG_ROOT)))
        sample_object(key, obj);
    if (nid && !(flags & FLAG_DISABLED) && (flags & FLAG_ROOT) && vptr == T->vt_soldier)
        sample_soldier(obj, nid);
    /* Control points and projectiles in flight: roots the viewer keys by the
     * map's own key (a projectile has no net id). */
    int cp = T->vt_control_point && vptr == T->vt_control_point;
    int proj = T->vt_projectile && vptr == T->vt_projectile;
    if (!(flags & FLAG_DISABLED) && (flags & FLAG_ROOT)) {
        if (cp) sample_cp(obj, key);
        else if (proj) sample_projectile(obj, key);
    }
    /* A weapon's projectile pool, made in its constructor and kept for its
     * life: looked at while the object is new (and once a file, live_pools),
     * not kept in the per-tick list for it. */
    if (is_fire_arms(vptr)) sample_pool(obj);
    return nid || cp || proj || vptr == T->vt_rot_bundle || vptr == T->vt_engine
        || vptr == T->vt_soldier;
#else
    sample_object(key, obj);
    return 1;
#endif
}

#if REC_TICK

/* The live set. The registered-objects map holds ~5,000 objects on a 32-slot
 * level, nearly all of them scenery that never moves; walking it is nine
 * tenths of a sample's cost (461 of 520 us, El Alamein 2026-10-04). The
 * registerObject and unregisterObject hooks keep the set exact; a new object
 * is looked at for PENDING_SAMPLES samples (its networkable may come after
 * its registration), then kept in g_dense or set aside as scenery. */
#define LIVE_SLOTS 32768            /* power of two; ~5k objects */
#define LIVE_REBUILD (30 * 10)      /* samples between full-walk rebuilds */
#define PENDING_SAMPLES 30

enum { LIVE_EMPTY = 0, LIVE_PENDING, LIVE_KEPT, LIVE_SCENERY, LIVE_DEAD };

typedef struct { uint32_t obj; uint32_t vptr; int32_t dense; uint16_t state; uint16_t age; uint32_t gen; } LiveEnt;

static LiveEnt *g_live;
static int32_t *g_dense;            /* indices into g_live */
static int g_dense_n;
static int g_live_used;             /* occupied + dead slots */
static int g_live_ok;               /* hooks in, one thread: the live set drives the samples */
static uint32_t g_live_age, g_live_count;
static pthread_t g_reg_thread;
static int g_reg_thread_set;

static uint32_t live_hash(uint32_t obj) { return (obj * 0x9e3779b1u) & (LIVE_SLOTS - 1); }

/* The slot of `obj` in g_live, or -1. A dead slot is probed past. */
static int live_find(uint32_t obj)
{
    for (uint32_t i = live_hash(obj), n = 0; n < LIVE_SLOTS; i = (i + 1) & (LIVE_SLOTS - 1), n++) {
        if (g_live[i].state == LIVE_EMPTY) return -1;
        if (g_live[i].obj == obj && g_live[i].state != LIVE_DEAD) return (int)i;
    }
    return -1;
}

static void live_rehash(void);

/* Take entry d out of the per-tick list (the last entry moves into its
 * place). Its g_live slot stays. */
static void dense_remove(int d)
{
    int slot = g_dense[d];
    g_live[slot].dense = -1;
    if (d != g_dense_n - 1) {
        g_dense[d] = g_dense[g_dense_n - 1];
        g_live[g_dense[d]].dense = d;
    }
    g_dense_n--;
}

/* `vptr`: 0 while the object may still be in its constructors (registration
 * can come before the most derived one sets it); set on first visit. */
static void live_add(uint32_t obj, uint32_t vptr)
{
    if (obj < 0x1000 || live_find(obj) >= 0) return;
    if (g_live_used >= LIVE_SLOTS * 3 / 4) live_rehash();
    if (g_live_used >= LIVE_SLOTS * 3 / 4) { g_live_ok = 0; return; }   /* full: back to walking */
    uint32_t i = live_hash(obj);
    while (g_live[i].state != LIVE_EMPTY && g_live[i].state != LIVE_DEAD) i = (i + 1) & (LIVE_SLOTS - 1);
    if (g_live[i].state == LIVE_EMPTY) g_live_used++;
    g_live[i].obj = obj;
    g_live[i].vptr = vptr;
    g_live[i].state = LIVE_PENDING;
    g_live[i].age = 0;
    g_live[i].dense = g_dense_n;
    g_dense[g_dense_n++] = (int32_t)i;
}

/* An unregistered object: its slot stays as a tombstone (LIVE_DEAD) so
 * probes past it still work, until a rehash clears it or an add reuses it. */
static void live_remove(uint32_t obj)
{
    int i = live_find(obj);
    if (i < 0) return;
    if (g_live[i].dense >= 0) dense_remove(g_live[i].dense);
    g_live[i].state = LIVE_DEAD;
}

/* Rehash: the dead slots go, every live entry keeps its state. */
static void live_rehash(void)
{
    LiveEnt *old = malloc(sizeof(LiveEnt) * LIVE_SLOTS);
    if (!old) { g_live_ok = 0; return; }
    memcpy(old, g_live, sizeof(LiveEnt) * LIVE_SLOTS);
    memset(g_live, 0, sizeof(LiveEnt) * LIVE_SLOTS);
    g_live_used = 0;
    g_dense_n = 0;
    for (int k = 0; k < LIVE_SLOTS; k++) {
        LiveEnt *o = &old[k];
        if (o->state == LIVE_EMPTY || o->state == LIVE_DEAD) continue;
        uint32_t i = live_hash(o->obj);
        while (g_live[i].state != LIVE_EMPTY) i = (i + 1) & (LIVE_SLOTS - 1);
        g_live[i] = *o;
        g_live_used++;
        g_live[i].dense = -1;
        if (o->state != LIVE_SCENERY) {
            g_live[i].dense = g_dense_n;
            g_dense[g_dense_n++] = (int32_t)i;
        }
    }
    free(old);
}

/* Reconcile with a full walk, the safety net for anything the hooks did not
 * see: objects the map holds and the set does not are added (pending), and
 * entries the map no longer holds are dropped. What the set already knows
 * keeps its state, so the scenery is not looked at again. */
static uint32_t g_live_gen;

static void live_rebuild(uint32_t header, uint32_t count)
{
    g_live_age = 0;
    g_live_gen++;
    uint32_t node = read_u32(header + T->node_leftmost_off);
    uint32_t steps = 0;
    while (node && node != header && steps < count + 16) {
        steps++;
        uint32_t obj = read_u32(node + T->node_value_off);
        if (obj >= T->min_addr) {
            int i = live_find(obj);
            if (i < 0) {
                live_add(obj, read_u32(obj));
                i = live_find(obj);
            }
            if (i >= 0) g_live[i].gen = g_live_gen;
        }
        node = T->tree_successor(node, header);
    }
    int dead = 0;
    for (int k = 0; k < LIVE_SLOTS; k++) {
        LiveEnt *e = &g_live[k];
        if (e->state == LIVE_EMPTY || e->state == LIVE_DEAD) { dead += e->state == LIVE_DEAD; continue; }
        if (e->gen == g_live_gen) continue;
        if (e->dense >= 0) dense_remove(e->dense);
        e->state = LIVE_DEAD;
        dead++;
    }
    if (dead > LIVE_SLOTS / 8) live_rehash();
}

/* One sample over the live set: the kept and the pending. */
static void live_visit(void)
{
    for (int d = 0; d < g_dense_n; ) {
        LiveEnt *e = &g_live[g_dense[d]];
        uint32_t vptr = read_u32(e->obj);
        if (!e->vptr) e->vptr = vptr;
        else if (vptr != e->vptr) {
            /* Destroyed without an unregisterObject we saw: drop it. */
            e->state = LIVE_DEAD;
            dense_remove(d);
            continue;
        }
        int keep = visit_object(read_u32(e->obj + T->obj_id_off), e->obj);
        if (e->state == LIVE_PENDING) {
            if (keep) e->state = LIVE_KEPT;
            else if (++e->age >= PENDING_SAMPLES) {
                e->state = LIVE_SCENERY;
                dense_remove(d);
                continue;
            }
        }
        d++;
    }
}

#if REC_STAGE3
/* Once a file: every weapon in the set, scenery included, for the pools a
 * new file must announce (a weapon is looked at only while it is new). */
static void live_pools(void)
{
    g_pools_due = 0;
    for (int k = 0; k < LIVE_SLOTS; k++) {
        LiveEnt *e = &g_live[k];
        if (e->state == LIVE_EMPTY || e->state == LIVE_DEAD || !is_fire_arms(e->vptr)) continue;
        if (read_u32(e->obj) != e->vptr) continue;   /* gone without an unregister */
        sample_pool(e->obj);
    }
}
#endif

/* ObjectManager::registerObject / unregisterObject, through their vtable
 * slots (every call is virtual: 164 and 60 call sites, none direct). */
static uint32_t g_orig_register, g_orig_unregister;
static uint32_t g_reg_calls, g_unreg_calls;

/* The live set has no lock, so it holds only while one thread registers
 * and unregisters. The first caller is taken to be that thread; a call
 * from any other turns the set off for good. */
static void live_check_thread(void)
{
    if (!g_reg_thread_set) { g_reg_thread = pthread_self(); g_reg_thread_set = 1; return; }
    if (g_live_ok && !pthread_equal(g_reg_thread, pthread_self())) {
        g_live_ok = 0;
        fprintf(stderr, "recorder: objects registered from two threads; sampling walks the map\n");
    }
}

REC_GAME_THREAD_ENTRY uint32_t recorder_register_object(void *om, uint32_t obj)
{
    uint32_t r = ((uint32_t (*)(void *, uint32_t))(uintptr_t)g_orig_register)(om, obj);
    g_reg_calls++;
    if (g_live) {
        live_check_thread();
        if (g_live_ok) live_add(obj, 0);
    }
    return r;
}

REC_GAME_THREAD_ENTRY uint32_t recorder_unregister_object(void *om, uint32_t obj)
{
    g_unreg_calls++;
    if (g_live) {
        live_check_thread();
        if (g_live_ok) live_remove(obj);
    }
    return ((uint32_t (*)(void *, uint32_t))(uintptr_t)g_orig_unregister)(om, obj);
}

/* Put `mine` in the vtable slot at address `slot`, only if the slot holds
 * `expect`. *orig is set before the slot changes, because the hook calls
 * through it. 1 when patched. */
static int patch_slot(uint32_t slot, uint32_t expect, void *mine, uint32_t *orig, const char *what)
{
    uint32_t have = 0;
    if (!slot || !T->safe_read(&have, 4, slot) || have != expect) {
        fprintf(stderr, "recorder: %s slot %08x holds %08x, not %08x: not hooked\n", what, slot, have, expect);
        return 0;
    }
    *orig = have;
    uint32_t p = (uint32_t)(uintptr_t)mine;
    if (!T->patch_write(slot, &p, 4)) {
        fprintf(stderr, "recorder: could not patch the %s slot\n", what);
        return 0;
    }
    return 1;
}

/* Allocate the live set and hook the two slots. On any failure g_live_ok
 * stays 0 and every sample walks the whole map. */
static void install_live_hooks(void)
{
    if (!T->om_register_slot) return;
    g_live = calloc(LIVE_SLOTS, sizeof(LiveEnt));
    g_dense = calloc(LIVE_SLOTS, sizeof(int32_t));
    if (!g_live || !g_dense) { free(g_live); free(g_dense); g_live = 0; g_dense = 0; return; }
    /* Unregister first: a register hooked alone would keep the dead. */
    if (!patch_slot(T->om_unregister_slot, T->om_unregister_fn, recorder_unregister_object,
                    &g_orig_unregister, "unregisterObject"))
        return;
    if (!patch_slot(T->om_register_slot, T->om_register_fn, recorder_register_object,
                    &g_orig_register, "registerObject")) {
        /* Put unregister back: the set would never grow. */
        T->patch_write(T->om_unregister_slot, &g_orig_unregister, 4);
        return;
    }
    g_live_ok = 1;
    g_live_age = LIVE_REBUILD;   /* the first sample builds it from the map */
    fprintf(stderr, "recorder: live set hooked (registerObject %08x, unregisterObject %08x)\n",
            T->om_register_slot, T->om_unregister_slot);
}

#if REC_STAGE3
/* GameServer::handleChatMessage(ChatMessage const&), through its vtable slot
 * (it has no direct caller): where every chat line passes once, whole. A
 * client's arrives in pieces and StringManager::processReceivedEvent
 * 0x0815d580 calls the slot when the last is in, with the sender's player id
 * the server filled in; the server's own lines come through GameServer::say
 * 0x08139cb0, sender -1. The handler queues the line on every receiving
 * connection but the sender's (README "Chat"), so this is the one place
 * that sees a line whoever is or is not connected to be sent it. The line
 * is read before the server handles it, by safe reads, and written as the
 * client recorder's chat record (write_chat_locked). Only
 * GameServer::sayClient 0x08139ff0, a server line to one client, does not
 * come this way. */
static uint32_t g_orig_chat;

REC_GAME_THREAD_ENTRY uint32_t recorder_chat_message(void *self, uint32_t msg)
{
    if (g_on && file_is_open() && msg >= T->min_addr) {
        uint32_t target = 1, len = 0;
        int32_t sender = -1;
        char text[CHAT_MAX];
        if (rd(&target, 4, msg + T->cm_target_off) && rd(&sender, 4, msg + T->cm_sender_off)
            && rd(&len, 4, msg + T->cm_len_off) && len) {
            if (len >= CHAT_MAX) len = CHAT_MAX - 1;
            if (rd(text, len, msg + T->cm_text_off)) {
                text[len] = 0;
                int pid = sender >= 0 && sender <= 255 ? sender : -1;
                double t = stamp_of(T->now_s());
                T->rec_lock();
                write_chat_locked(pid, pid >= 0 && target == 0, text, t);
                T->rec_unlock();
            }
        }
    }
    return ((uint32_t (*)(void *, uint32_t))(uintptr_t)g_orig_chat)(self, msg);
}

/* Point GameServer's handleChatMessage slot at recorder_chat_message. When
 * the target names no slot, or the slot holds something else, chat is put
 * together from its pieces instead (chat_piece_locked). */
static void install_chat_hook(void)
{
    if (!T->gs_chat_slot) return;
    if (!patch_slot(T->gs_chat_slot, T->gs_chat_fn, recorder_chat_message, &g_orig_chat, "handleChatMessage"))
        return;
    g_chat_hooked = 1;
    fprintf(stderr, "recorder: chat hook in GameServer::handleChatMessage's slot %08x\n", T->gs_chat_slot);
}
#endif

#endif /* REC_TICK */

/* --- the sampler ------------------------------------------------------------------ */

/* A file opens once the world holds this many registered objects: a level
 * is loaded (or loading), not the empty manager of a server between maps. */
#define OPEN_MIN_OBJECTS 64

/* Round state that belongs to one file (the sampling side's). */
static void reset_file_state(void)
{
    g_tracked_n = 0;
    hash_rebuild();
#if REC_STAGE3
    parts_reset();
    g_players_n = 0;
    T->rec_lock();
    g_kit_watch_n = 0;
    memset(g_who, 0, sizeof(g_who));
    memset(g_chat_lines, 0, sizeof(g_chat_lines));
    T->rec_unlock();
    g_soldiers_n = 0;
    g_round_played = 0;
    g_round_split = 0;
    g_level_written = 0;
    g_mod_source = MOD_UNKNOWN;
    g_next_mod_check = 0.0;
    g_level_name[0] = 0;
    g_anim_written = 0;
    g_tickets[0] = g_tickets[1] = -1;
    g_score_manager = 0;
    g_points_written = 0;
    g_cps_n = 0;
    g_proj_n = 0;
    g_heals_n = 0;   /* a visit open across files is not ended in the next */
    memset(g_stat_names, 0, sizeof(g_stat_names));
    memset(g_last_control, 0, sizeof(g_last_control));
    memset(g_last_kit, 0, sizeof(g_last_kit));
    memset(g_said_who, 0, sizeof(g_said_who));
    /* The next file announces every pool standing again. */
    POOL_LOCK();
    g_pool_file++;
    g_pools_due = 1;
    g_pools_written = 0;
    POOL_UNLOCK();
#endif
}

/* Close this file with its end record; the next sample opens a fresh one
 * with a fresh clock. */
static void split_file(const char *why)
{
    acc_flush_all();
    T->rec_lock();
    file_close_locked(T->now_s() - g_t0);
    g_t0 = 0.0;
    T->rec_unlock();
    reset_file_state();
    fprintf(stderr, "recorder: file closed (%s)\n", why);
}

/* The sampling side's state across samples. */
static double s_next_sample;
static uint32_t s_peak_count;      /* this file's most registered objects */
static double s_next_level_check;
/* After an unload split: the fewest objects seen since. The next file opens
 * once the count climbs OPEN_MIN_OBJECTS above it (the next level loading),
 * not on the way down. */
static int s_after_unload;
static uint32_t s_trough;
static int s_low_samples;          /* consecutive samples under peak / 4 */
static char s_other_level[64];     /* a different level name, seen once */
static uint32_t s_last_count;      /* registered objects at the last sample */

/* One sample of the world. Tick mode calls it on the game thread when a
 * sample is due; the sampler thread calls it every 30 Hz wake-up and it
 * decides by the clock. */
static void sampler_step(int tick_mode)
{
    uint32_t om = read_u32(T->object_manager_ptr);
    uint32_t count = om >= T->min_addr ? read_u32(om + T->map_count_off) : 0;
    s_last_count = count;

    if (!file_is_open()) {
        if (s_after_unload) {
            if (count < s_trough) s_trough = count;
            if (count < s_trough + OPEN_MIN_OBJECTS) return;
            s_after_unload = 0;
        }
        if (count < OPEN_MIN_OBJECTS) return;
        T->rec_lock();
        if (!file_is_open() && g_on) {   /* g_on: shutdown may have run meanwhile */
            file_open_locked();
            if (file_is_open()) {
                g_t0 = T->now_s();
                s_next_sample = 1.0 / g_hz;
                s_next_level_check = 2.0;
                s_peak_count = 0;
#if REC_STAGE3
                held_flush_locked();
#endif
            }
        }
        T->rec_unlock();
        if (!file_is_open()) { g_on = 0; return; }
    }

    double t = T->now_s() - g_t0;
    if (!tick_mode) {
        if (t < s_next_sample) return;
        if (T->sample_reset_next) s_next_sample = t + 1.0 / g_hz;
        else s_next_sample += 1.0 / g_hz;
    }

    if (!om || om < T->min_addr) return;

#if REC_STAGE3
    /* A new round on the same level (emit_line): its events are held. */
    if (g_round_split) {
        split_file("round restarted");
        return;
    }
#endif

    /* A map change: the world emptied (the level unloading -- a same-map
     * reload changes no name), or the setup names another level than the one
     * this file announced. One file per level. */
    if (count > s_peak_count && count <= 1000000u) s_peak_count = count;
    if (s_peak_count >= 4 * OPEN_MIN_OBJECTS && count < s_peak_count / 4) {
        if (++s_low_samples >= 3) {
            s_low_samples = 0;
            split_file("world unloaded");
            s_after_unload = 1;
            s_trough = count;
            return;
        }
    } else {
        s_low_samples = 0;
    }
#if REC_STAGE3
    if (g_level_written && t >= s_next_level_check) {
        s_next_level_check = t + 2.0;
        char level[64];
        uint32_t gpm;
        read_level(level, sizeof(level), &gpm);
        if (level[0] && strcmp(level, g_level_name) != 0) {
            if (!strcmp(level, s_other_level)) {
                s_other_level[0] = 0;
                split_file("level changed");
                return;
            }
            snprintf(s_other_level, sizeof(s_other_level), "%s", level);
        } else {
            s_other_level[0] = 0;
        }
    }
#endif

    uint32_t header = read_u32(om + T->map_head_off);
    if (!header || header < T->min_addr) return;

    if (g_debug) {
        static double last_dbg = 0.0;
#if REC_STAGE3
        static int census_done = 0;
        if (!census_done && g_tracked_n > 0) {
            census_done = 1;
            /* One-shot census: every registered object's vptr, and the
             * flags word, to see which classes the map holds. */
            struct { uint32_t vt; int n; } top[32] = {};
            int ntop = 0;
            uint32_t n2 = read_u32(header + T->node_leftmost_off);
            uint32_t ms2 = read_u32(om + T->map_count_off) + 16;
            uint32_t st2 = 0;
            while (n2 && n2 != header && st2 < ms2) {
                st2++;
                uint32_t o2 = read_u32(n2 + T->node_value_off);
                if (o2 >= 0x1000) {
                    uint32_t v2 = read_u32(o2);
                    int found = 0;
                    for (int i = 0; i < ntop; i++)
                        if (top[i].vt == v2) { top[i].n++; found = 1; break; }
                    if (!found && ntop < 32) { top[ntop].vt = v2; top[ntop++].n = 1; }
                }
                n2 = T->tree_successor(n2, header);
            }
            fprintf(stderr, "recorder dbg: vptr census:");
            for (int i = 0; i < ntop; i++) {
                fprintf(stderr, " %08x:%d", top[i].vt, top[i].n);
            }
            fprintf(stderr, "\n");
            /* Name one object of each top vptr (from the object's own
             * template): tells the rot/engine/soldier vtables apart. */
            uint32_t n3 = read_u32(header + T->node_leftmost_off);
            uint32_t ms3 = read_u32(om + T->map_count_off) + 16;
            uint32_t st3 = 0;
            while (n3 && n3 != header && st3 < ms3) {
                st3++;
                uint32_t o3 = read_u32(n3 + T->node_value_off);
                if (o3 >= 0x1000) {
                    uint32_t v3 = read_u32(o3);
                    for (int i = 0; i < ntop; i++) {
                        if (top[i].vt != v3 || top[i].n < 1) continue;
                        if (top[i].n == -1) break;
                        uint32_t t3 = read_u32(o3 + T->obj_tmpl_off);
                        char nm[64] = "";
                        if (t3 >= T->min_tmpl_addr)
                            T->read_template_name(t3, nm, sizeof(nm));
                        fprintf(stderr, "recorder dbg: vt %08x count %d tmpl '%s'\n",
                                top[i].vt, top[i].n, nm);
                        top[i].n = -1;   /* named */
                    }
                }
                n3 = T->tree_successor(n3, header);
            }
            fprintf(stderr, "recorder dbg: expect rot=%08x engine=%08x soldier=%08x\n",
                    T->vt_rot_bundle, T->vt_engine, T->vt_soldier);
            /* w32 layout probes: the playerManager's list fields, and one
             * root object's tail (+0xb0..+0x110: root cache / component
             * map region, see research/w32ded-offsets.md pass 4). */
            uint32_t pmx = read_u32(T->player_manager_ptr);
            fprintf(stderr, "recorder dbg: pm %08x:", pmx);
            if (pmx >= 0x1000)
                for (int w = 0; w < 0x40; w += 4)
                    fprintf(stderr, " +%x=%08x", w, read_u32(pmx + w));
            fprintf(stderr, "\n");
            uint32_t n4 = read_u32(header + T->node_leftmost_off);
            uint32_t ms4 = read_u32(om + T->map_count_off) + 16;
            uint32_t st4 = 0;
            while (n4 && n4 != header && st4 < ms4) {
                st4++;
                uint32_t o4 = read_u32(n4 + T->node_value_off);
                n4 = T->tree_successor(n4, header);
                if (o4 < 0x1000) continue;
                if ((read_u32(o4 + 4) & 0x02000000u) &&
                    T->net_id_of(o4) && !(read_u32(o4 + 4) & 1u)) {
                    fprintf(stderr, "recorder dbg: root %08x tail:",
                            o4);
                    for (int w = 0xb0; w < 0x110; w += 4)
                        fprintf(stderr, " +%x=%08x", w, read_u32(o4 + w));
                    fprintf(stderr, "\n");
                    break;
                }
            }
        }
        if (t < last_dbg) last_dbg = t;   /* a new file's clock */
        if (t - last_dbg > 5.0) {
            last_dbg = t;
            fprintf(stderr, "recorder dbg: count=%u tracked=%d players=%d parts=%d soldiers=%d kitwatch=%d held=%d evcalls=%d fires=%d/%d hits=%d impacts=%d\n",
                    read_u32(om + T->map_count_off), g_tracked_n, g_players_n, g_parts_n, g_soldiers_n,
                    g_kit_watch_n, g_held_n, g_event_calls, g_fire_written, g_fire_calls,
                    g_hits_written, g_impacts_written);
            if (g_debug) {
                fprintf(stderr, "recorder dbg: types:");
                for (int ty = 0; ty < 64; ty++)
                    if (g_event_type_hist[ty]) fprintf(stderr, " %02x:%d", ty, g_event_type_hist[ty]);
                fprintf(stderr, "\n");
            }
        }
#else
        if (t - last_dbg > 5.0) {
            last_dbg = t;
            fprintf(stderr, "recorder dbg: count=%u tracked=%d\n",
                    read_u32(om + T->map_count_off), g_tracked_n);
        }
#endif
    }

    g_t = t;
    g_gen++;
#if REC_STAGE3
    for (int i = 0; i < g_soldiers_n; i++) g_soldiers[i].seen = 0;

    if (!g_level_written) write_level();
    if (g_level_written && g_mod_source < MOD_ACTIVE && g_t >= g_next_mod_check)
        write_round_mod();
#endif

#if REC_TICK
    /* The live set: every registered object, kept by the registerObject /
     * unregisterObject hooks, and the ones worth a look in g_dense. Rebuilt
     * from a full walk every LIVE_REBUILD samples, and at once when the world
     * shrinks by half (a level unloading with deleteAllRegisteredObjects,
     * which three direct calls reach without unregisterObject). */
    if (g_live_ok) {
        if (++g_live_age >= LIVE_REBUILD || count < g_live_count / 2) live_rebuild(header, count);
        g_live_count = count;
        live_visit();
#if REC_STAGE3
        if (g_pools_due) live_pools();
#endif
    } else
#endif
    {
        /* Walk bounded to the map's own count + 16: during map load a node
         * can be walked whose successor cycles (the same spin the lnxded
         * sampler hit; see research/01-poc-and-stage-3.md). */
        uint32_t node = read_u32(header + T->node_leftmost_off);
        uint32_t max_steps = (T->walk_clamp_count && count > 100000u ? 100000u : count) + 16;
        uint32_t steps = 0;
        while (node && node != header && steps < max_steps) {
            steps++;
            uint32_t obj = read_u32(node + T->node_value_off);
            if (obj >= T->min_addr) visit_object(read_u32(node + T->node_key_off), obj);
            node = T->tree_successor(node, header);
        }
    }

#if REC_STAGE3
    soldiers_prune();
    sample_players();
    projectiles_gone();
    sample_tickets(t);
    kit_watch_compact();
    if (g_gen % 10 == 0) parts_prune(g_gen);
#endif

    /* vanishings: ids whose generation is behind, compacted away. One whose
     * net id another object took in this sample has its d already
     * (nid_taken). */
    int w = 0;
    for (int i = 0; i < g_tracked_n; i++) {
        if (g_tracked[i].gen != g_gen) {
            if (!g_tracked[i].gone) write_gone(&g_tracked[i]);
            continue;
        }
        if (w != i) g_tracked[w] = g_tracked[i];
        w++;
    }
    if (w != g_tracked_n) {
        g_tracked_n = w;
        hash_rebuild();
    }
    acc_flush_all();
}

/* A sample or hook that faulted (the target's guard caught it and cut it
 * short), outside the guard. Counted a file; at MAX_FAULTS the file gets its
 * end record and recording stops for the rest of the process, as tick mode's
 * does. Thread mode's sampler and the w32ded detours call it. */
void recorder_core_fault(const char *where)
{
    T->rec_lock();
    g_faults++;
    if (g_faults <= 5)
        fprintf(stderr, "recorder: a fault in the %s (%d); that pass is cut short\n", where, g_faults);
    if (g_faults >= MAX_FAULTS && g_on) {
        g_on = 0;
        file_close_locked(T->now_s() - g_t0);
        g_t0 = 0.0;
        fprintf(stderr, "recorder: %d faults in one file, recording stopped\n", g_faults);
    }
    T->rec_unlock();
}

int recorder_core_on(void) { return g_on; }

#if !REC_TICK
static void sample_step(void *arg) { (void)arg; sampler_step(0); }

/* Thread mode's sampler thread: wakes once a 30 Hz tick and never returns.
 * Each sample runs inside the target's fault guard where it has one. */
static void *sampler(void *arg)
{
    (void)arg;
    for (;;) {
        T->rec_sleep();
        if (!g_on) continue;
        t_in_sample = 1;
        int ok = 1;
        if (!T->run_guarded) sampler_step(0);
        else ok = T->run_guarded(sample_step, 0);
        if (!ok) acc_flush_all();   /* what the sample made before the fault is good */
        t_in_sample = 0;
        T->rec_lock();
        sbuf_commit_locked();
        T->rec_unlock();
        if (!ok) recorder_core_fault("sample");
    }
    return 0;
}
#endif

/* --- tick mode: the game thread samples ------------------------------------------- */

#if REC_TICK

/* The fault guard. The tick sample reads the game's memory with plain loads
 * (exact, and a few hundred times cheaper than a /proc/self/mem pread). A
 * pointer the recorder misjudges must not take the server down: a SIGSEGV
 * or SIGBUS on the game thread inside the sample jumps back to the tick
 * entry, which ends the sample there. Any other fault goes to whatever
 * handler was installed before ours, or to the default action. */
static sigjmp_buf g_guard_jmp;
static volatile sig_atomic_t g_guard_on;
static pthread_t g_game_thread;
static struct sigaction g_prev_segv, g_prev_bus;
/* The faulted samples one file may have (g_faults, zeroed when a file
 * opens): a stray one now and then over days is not a reason to stop, this
 * many in one level is. */
/* SIGSEGV and SIGBUS, process-wide: a signal on another thread, or on the
 * game thread outside a sample, is passed on. */
static void guard_handler(int sig, siginfo_t *si, void *uc)
{
    if (g_guard_on && g_in_read && pthread_equal(pthread_self(), g_game_thread)) {
        g_guard_on = 0;
        g_in_read = 0;
        siglongjmp(g_guard_jmp, sig);
    }
    struct sigaction *prev = sig == SIGBUS ? &g_prev_bus : &g_prev_segv;
    if ((prev->sa_flags & SA_SIGINFO) && prev->sa_sigaction) {
        prev->sa_sigaction(sig, si, uc);
        return;
    }
    if (!(prev->sa_flags & SA_SIGINFO) && prev->sa_handler != SIG_DFL && prev->sa_handler != SIG_IGN) {
        prev->sa_handler(sig);
        return;
    }
    /* Nothing before us: restore the default; the faulting instruction runs
     * again and the process dies as it would have without the recorder. */
    struct sigaction dfl;
    memset(&dfl, 0, sizeof(dfl));
    dfl.sa_handler = SIG_DFL;
    sigaction(sig, &dfl, 0);
}

/* Ours, ahead of whatever the server installed (checked each sample: the
 * engine may install its own after we did). */
static void guard_install_one(int sig, struct sigaction *prev)
{
    struct sigaction cur;
    if (sigaction(sig, 0, &cur) == 0 && (cur.sa_flags & SA_SIGINFO) && cur.sa_sigaction == guard_handler)
        return;
    struct sigaction sa;
    memset(&sa, 0, sizeof(sa));
    sa.sa_sigaction = guard_handler;
    sa.sa_flags = SA_SIGINFO;
    sigemptyset(&sa.sa_mask);
    /* `cur` is never ours here, so the handler passed on to is never this
     * one (which would call itself until the stack ran out). */
    *prev = cur;
    sigaction(sig, &sa, 0);
}

static void guard_install(void)
{
    guard_install_one(SIGSEGV, &g_prev_segv);
    guard_install_one(SIGBUS, &g_prev_bus);
}

/* Samples per tick: the server simulates at 30 Hz (D-1); replaySampleHz is
 * rounded to a whole number of ticks. */
static uint32_t g_tick_n, g_tick_div = 1;

static double g_server_sum, g_server_max;
static uint32_t g_server_n;

/* What the sample costs the game thread, written once a minute as a `perf`
 * line (the viewer skips it) and to stderr. */
static double g_perf_sum, g_perf_max, g_perf_next, g_perf_last_t;
static uint32_t g_perf_n, g_perf_bursts;

/* Every g_tick_div ticks: one sample inside the fault guard, its lines
 * committed to the queue, and the perf line's totals kept. On the game
 * thread (core.h). */
void recorder_core_tick(void)
{
    if (!g_on) return;
#if REC_STAGE3
    status_end_of_tick();   /* every tick, sampled or not */
    heals_end_of_tick();
#endif
    if (++g_tick_n % g_tick_div) return;
    g_game_thread = pthread_self();
    guard_install();
    double t0 = T->now_s();
    g_in_sample = 1;
    if (sigsetjmp(g_guard_jmp, 1) == 0) {
        g_guard_on = 1;
        g_direct = 1;
        sampler_step(1);
        g_direct = 0;
        g_guard_on = 0;
    } else {
        g_direct = 0;
        g_guard_on = 0;
        g_in_read = 0;
        anim_line_free();   /* the anim table's line, if the fault cut it short */
        g_faults++;
        if (g_faults <= 5)
            fprintf(stderr, "recorder: a read faulted in the tick sample (%d); that sample is cut short\n", g_faults);
        acc_flush_all();   /* what the sample made before the fault is good */
    }
    g_in_sample = 0;
    T->rec_lock();
    sbuf_commit_locked();
    if (g_faults >= MAX_FAULTS && g_on) {
        /* Given up, for the rest of the process: the file gets its end
         * record and is closed, and with g_on off no hook writes, holds or
         * opens anything after it. */
        g_on = 0;
        file_close_locked(T->now_s() - g_t0);
        g_t0 = 0.0;
        fprintf(stderr, "recorder: %d faulted samples in one file, recording stopped\n", g_faults);
    }
    T->rec_unlock();

    double t1 = T->now_s();
    double us = (t1 - t0) * 1e6;
    g_perf_sum += us;
    if (us > g_perf_max) g_perf_max = us;
    g_perf_n++;
    /* Two samples closer than half a sample period: the server stepped
     * several ticks in one frame (a catch-up, D-4), and the stamps bunch. */
    if (g_perf_last_t > 0.0 && t0 - g_perf_last_t < 0.5 * g_tick_div / 30.0) g_perf_bursts++;
    g_perf_last_t = t0;
    if (t1 >= g_perf_next) {
        if (g_perf_next > 0.0 && g_perf_n && file_is_open()) {
            char line[256];
            double server_mean = g_server_n ? g_server_sum / g_server_n : 0.0;
            snprintf(line, sizeof(line),
                "{\"k\":\"perf\",\"t\":%.3f,\"samples\":%u,\"mean_us\":%.0f,\"max_us\":%.0f"
                ",\"tick_mean_us\":%.0f,\"tick_max_us\":%.0f"
                ",\"objects\":%u,\"bursts\":%u,\"faults\":%d,\"dropped\":%u}",
                t1 - g_t0, g_perf_n, g_perf_sum / g_perf_n, g_perf_max, server_mean, g_server_max,
                s_last_count, g_perf_bursts, g_faults, g_q_dropped);
            write_line(line);
            fprintf(stderr, "recorder: %u samples, %.0f us mean, %.0f us max; the server's tick %.0f us mean, "
                    "%.0f max; %u objects, %u bursts\n",
                    g_perf_n, g_perf_sum / g_perf_n, g_perf_max, server_mean, g_server_max,
                    s_last_count, g_perf_bursts);
            int pending = 0, kept = 0, dead = 0;
            for (int k = 0; g_live && k < LIVE_SLOTS; k++) {
                pending += g_live[k].state == LIVE_PENDING;
                kept += g_live[k].state == LIVE_KEPT;
                dead += g_live[k].state == LIVE_DEAD;
            }
            fprintf(stderr, "recorder: live set %s: dense %d (kept %d, pending %d), dead slots %d, used %d; "
                    "registered %u, unregistered %u this minute; %u pools this file\n", g_live_ok ? "on" : "off",
                    g_dense_n, kept, pending, dead, g_live_used, g_reg_calls, g_unreg_calls, g_pools_written);
            g_reg_calls = g_unreg_calls = 0;
        }
        g_perf_sum = g_perf_max = 0.0;
        g_perf_n = g_perf_bursts = 0;
        g_server_sum = g_server_max = 0.0;
        g_server_n = 0;
        g_perf_next = t1 + 60.0;
    }
}

/* GameServer::simulateFrame, through its vtable slot: the server's one tick.
 * Called once per tick from GameServer::update's tick loop (0x081329a6);
 * returns 1 in eax (no x87 result to preserve). The float is passed through
 * as its bits. */
static uint32_t g_orig_simulate;

/* The server's own tick is timed beside ours for the perf line
 * (g_server_*). */

REC_GAME_THREAD_ENTRY uint32_t recorder_simulate_frame(void *self, uint32_t dt_bits)
{
    double t0 = g_on ? T->now_s() : 0.0;
    uint32_t r = ((uint32_t (*)(void *, uint32_t))(uintptr_t)g_orig_simulate)(self, dt_bits);
    if (g_on) {
        double us = (T->now_s() - t0) * 1e6;
        g_server_sum += us;
        if (us > g_server_max) g_server_max = us;
        g_server_n++;
    }
    recorder_core_tick();
    return r;
}

/* Point GameServer's simulateFrame slot at recorder_simulate_frame. 0 when
 * the target names no slot or the slot holds something else: then nothing
 * here calls recorder_core_tick. */
static int install_tick_hook(void)
{
    if (!T->gs_simulate_slot) return 0;
    uint32_t have = 0;
    if (!T->safe_read(&have, 4, T->gs_simulate_slot) || have != T->gs_simulate_fn) {
        fprintf(stderr, "recorder: simulateFrame slot %08x holds %08x, not %08x: no tick hook\n",
                T->gs_simulate_slot, have, T->gs_simulate_fn);
        return 0;
    }
    g_orig_simulate = have;
    uint32_t mine = (uint32_t)(uintptr_t)recorder_simulate_frame;
    if (!T->patch_write(T->gs_simulate_slot, &mine, 4)) {
        fprintf(stderr, "recorder: could not patch the simulateFrame slot\n");
        return 0;
    }
    fprintf(stderr, "recorder: tick hook in GameServer::simulateFrame's slot %08x\n", T->gs_simulate_slot);
    return 1;
}

#endif /* REC_TICK */

/* --- entry --------------------------------------------------------------- */

/* The target's entry point calls this once (core.h). With recording off in
 * recorder.con it stops after the config: nothing is allocated, patched or
 * started. */
void recorder_core_init(const struct rec_target *target)
{
    T = target;
    read_config();
    if (!g_on) return;
    g_tracked = calloc(MAX_TRACKED, sizeof(Tracked));
    g_hash = calloc(HASH_SLOTS, sizeof(int32_t));
    if (!g_tracked || !g_hash) {
        fprintf(stderr, "recorder: out of memory at load, not started\n");
        g_on = 0;
        return;
    }
    /* Without it a d may follow the o of the object that took its net id. */
    g_nid_key = calloc(65536, sizeof(uint32_t));
#if REC_STAGE3
    g_parts = calloc(MAX_PARTS, sizeof(Part));
    g_players = calloc(MAX_PLAYERS, sizeof(Plyr));
    g_held = calloc(HELD_MAX, sizeof(HeldEvent));
    if (!g_parts || !g_players || !g_held) {
        fprintf(stderr, "recorder: out of memory at load, not started\n");
        g_on = 0;
        return;
    }
    /* Without it the sample writes no pools; the hook's events still go. */
    if (T->vt_fire_arms) g_pools = calloc(65536, sizeof(PoolSeen));
#endif
    hash_rebuild();
#if REC_STAGE3
    T->install_detours();
#else
    if (T->install_detours) T->install_detours();   /* w32ded: stubbed */
#endif
#if REC_TICK
    g_tick_div = (uint32_t)((30.0 / g_hz) + 0.5);
    if (g_tick_div < 1) g_tick_div = 1;
    install_tick_hook();   /* the harness has no slot: it calls recorder_core_tick */
    install_live_hooks();
#if REC_STAGE3
    install_destroy_hook();
    install_chat_hook();
#endif
    T->start_sampler_thread(writer);
    fprintf(stderr, "recorder: writer thread started; sampling every %u tick(s)\n", g_tick_div);
#else
    T->start_sampler_thread(writer);
    T->start_sampler_thread(sampler);
    fprintf(stderr, "recorder: writer and sampler threads started\n");
#endif
}

/* Detach: close the recording with its end record (w32ded's DllMain at
 * DLL_PROCESS_DETACH, lnxded's destructor when the server exits). */
void recorder_core_shutdown(void)
{
    if (!T) return;
    /* A Windows process exit has killed every other thread before this runs,
     * wherever they stood: a lock one of them held is never released. With
     * a try-lock the target has, a lock that is not free costs the file's
     * tail, not a server that cannot exit. */
    if (T->rec_trylock) {
        if (!T->rec_trylock()) return;
    } else {
        T->rec_lock();
    }
    g_on = 0;   /* nothing opens a new file after this */
    file_close_locked(T->now_s() - g_t0);
    T->rec_unlock();
    g_writer_quit = 1;
    /* A second at most for a writer mid-drain; none where the target can
     * only try-lock (a dead writer never lets go). */
    int ticks = T->rec_trylock ? 0 : 30;
    drain_try(ticks);
    drain_try(ticks);   /* both buffers: the writer may have swapped meanwhile */
}
