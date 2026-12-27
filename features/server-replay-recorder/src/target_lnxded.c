/*
 * The lnxded target layer (bf1942_lnxded, the lab's non-PIE ET_EXEC).
 *
 * Platform specifics: /proc/self/mem preads for both safe reads and .text
 * patching (32-bit off_t sign-extends 0xf7xxxxxx heap addresses -- the
 * offsets are 64-bit: _FILE_OFFSET_BITS 64), SGI-STL string/map layouts,
 * an ELF-constructor entry and a pthread sampler, and stage 3's RWX
 * trampoline detours patched through /proc/self/mem. Offsets in core.h's
 * table; derivation in research/.
 */

#define _FILE_OFFSET_BITS 64

#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <pthread.h>
#include <fcntl.h>
#include <unistd.h>
#include <sys/mman.h>
#include <sys/stat.h>
#include <time.h>

#include "core.h"

/* --- safe reads --------------------------------------------------------- */

/* A torn read or a pointer racing a destroy must not kill the server.
 * Read through the kernel's copy of our own address space. Offsets are
 * 64-bit even in this 32-bit process: heap addresses top out in 0xf7xxxxxx,
 * which a 32-bit off_t sign-extends and fails on. */
static int mem_fd = -1;
static int mem_fd_write = -1;

static int lnxded_safe_read(void *dst, size_t len, uintptr_t addr)
{
    if (mem_fd < 0) mem_fd = open("/proc/self/mem", O_RDONLY);
    if (mem_fd < 0) return 0;
    return pread(mem_fd, dst, len, (off_t)addr) == (ssize_t)len;
}

/* The detour installer: .text is mapped read-only, /proc/self/mem writes
 * through the page protection (the standard self-patching route). */
static int lnxded_patch_write(uintptr_t addr, const void *src, size_t len)
{
    if (mem_fd_write < 0) mem_fd_write = open("/proc/self/mem", O_WRONLY);
    if (mem_fd_write < 0) return 0;
    return pwrite(mem_fd_write, src, len, (off_t)addr) == (ssize_t)len;
}

/* --- std::string / names ------------------------------------------------- */

/* A std::string in this libstdc++ (SGI) is one pointer to the chars. Up to
 * 127 of them are read in one pread, which stops short where the mapping
 * ends: the string is then what was read, cut at its terminator or there. */
static void lnxded_read_string(uintptr_t str_obj, char *out, size_t cap)
{
    out[0] = 0;
    if (str_obj < 0x1000) return;
    uint32_t sp = read_u32(str_obj);
    if (sp < 0x1000) return;
    char buf[128];
    if (mem_fd < 0) mem_fd = open("/proc/self/mem", O_RDONLY);
    if (mem_fd < 0) return;
    ssize_t got = pread(mem_fd, buf, sizeof(buf) - 1, (off_t)sp);
    if (got <= 0) return;
    size_t n = strnlen(buf, (size_t)got);
    if (n >= cap) n = cap - 1;
    memcpy(out, buf, n);
    out[n] = 0;
}

/* The template's name: ObjectTemplate::getName 0x081d4c60 returns the
 * std::string at tmpl+8 (same pointer shape). */
static void lnxded_read_template_name(uintptr_t tmpl, char *out, size_t cap)
{
    lnxded_read_string(tmpl + 8, out, cap);
}

/* The networkable's u16 id: IObject+0x68 -> NetworkableBase, word at +4
 * (the shape GameEventManager::createPlayer 0x0812d080 reads to fill an
 * event's netId fields; verified live on a soldier). The getNetworkable
 * virtual is NOT the way on the server: the IObject slots past +0xb4 are
 * pure-virtual in BObject<IObject>'s vtable. */
static uint32_t lnxded_net_id_of(uintptr_t obj)
{
    uint32_t net = read_u32(obj + 0x68);
    if (net < 0x1000) return 0;
    return read_u32(net + 4) & 0xffff;
}

/* CLOCK_MONOTONIC: it stops while the host is suspended, so a recording's
 * `t` skips a suspend that the server's own event log shows. */
static double lnxded_now_s(void)
{
    struct timespec ts;
    clock_gettime(CLOCK_MONOTONIC, &ts);
    return (double)ts.tv_sec + (double)ts.tv_nsec * 1e-9;
}

/* --- an SGI-STL rb-tree walk ---------------------------------------------- */

/* This libstdc++'s map: header-node pointer; a node: color 0, parent +4,
 * left +8, right +0xc, pair key +0x10, value +0x14 (the shape the
 * registered-objects map at om+0x94 and ObjectTemplateManager's at mgr+8
 * share). Walk from the leftmost (header.left), in-order successor: right
 * subtree's leftmost, else climb to the ancestor whose left child this is. */
static uint32_t lnxded_tree_successor(uint32_t node, uint32_t header)
{
    uint32_t right = read_u32(node + 0xc);
    if (right != header && right) {
        node = right;
        /* Bounded: a node the game thread frees mid-walk can point anywhere,
         * and an unbounded descent or climb then spins the sampler for good
         * (a client's disconnect, 2026-10-04). A tree this size is < 64 deep. */
        for (int d = 0; d < 64; d++) {
            uint32_t left = read_u32(node + 8);
            if (!left || left == header) break;
            node = left;
        }
        return node;
    }
    uint32_t parent = read_u32(node + 4);
    for (int d = 0; d < 64 && parent && parent != header; d++) {
        if (read_u32(parent + 8) == node) return parent;
        node = parent;
        parent = read_u32(node + 4);
    }
    return header;
}

/* --- threads --------------------------------------------------------------- */

/* The core's write lock (rec_lock / rec_unlock): a default mutex, so a
 * thread that takes it twice deadlocks. */
static pthread_mutex_t g_write_lock = PTHREAD_MUTEX_INITIALIZER;

static void lnxded_lock(void)   { pthread_mutex_lock(&g_write_lock); }
static void lnxded_unlock(void) { pthread_mutex_unlock(&g_write_lock); }

/* One 30 Hz tick, for the thread-mode sampler. The lnxded build is tick
 * mode (REC_TICK=1), where nothing calls it. */
static void lnxded_sleep(void)
{
    const struct timespec tick = { 0, (long)(1e9 / 30.0) };
    nanosleep(&tick, 0);
}

/* replays/ under the server's cwd. The writer thread calls it at every
 * file open. */
static void lnxded_make_replays_dir(void)
{
    (void)mkdir("replays", 0755);   /* EEXIST is fine */
}

/* A detached thread running fn(0): in tick mode the core's writer, not a
 * sampler. 0 when the thread could not be made. */
static int lnxded_start_sampler_thread(void *(*fn)(void *))
{
    pthread_t th;
    if (pthread_create(&th, 0, fn, 0) != 0) return 0;
    pthread_detach(th);
    return 1;
}

/* --- detour stubs and installation --------------------------------------------- */

extern volatile int g_hook_active;   /* core: addEventToSendQueue patched */
extern int g_debug;

/* The detour sites and the functions the fire hook calls. */
#define ADD_EVENT_SEND_QUEUE 0x0812d730u  /* GameEventManager::addEventToSendQueue */
#define SEND_EVENT_TO_ALL    0x08153b10u  /* GameServer::sendGameEventToAll(const&, bool) */
#define FIRE_BARREL          0x0828aba0u  /* FireArms::fireBarrel(IPlayer*, Mat4&, int) */
#define FIRE_POST_FAKE_TEST  0x0828a230u  /* inside FireArms::Fire, past the fakeFire test */
#define ADD_BULLETS_GIVING_DAMAGE 0x08054910u /* BFPlayer::addBulletsGivingDamage(unsigned) */
#define HANDLE_PROJ_COLLISION 0x08153ba0u /* GameServer::handleCollisionForProjectile(IObject*, IObject*, Vec3 const& x3, int, int) */
#define HIT_FROM_SITE        0x0814bd5eu  /* inside GameServer::_giveDamage 0x0814b870: a seat's player's hit sector is chosen */
#define TRIGGER_SPECIAL      0x081591a0u  /* GameServer::triggerSpecialGameEvent(SpecialGameEventType, void*) */
#define SPAWN_REQUEST_SITE   0x08136c12u  /* inside GameServer::handleGameEventManagerEvent: the SpawnRequest case */
#define AI_SET_SPAWN_GROUP   0x085dceb0u  /* ai::AIPlayer::setSpawnGroup(int) */
#define AI_SET_SPAWN_KIT     0x085dced0u  /* ai::AIPlayer::setSpawnKit(int) */
#define MEDPACK_OTHER_SITE   0x08276c6fu  /* inside BFSoldier::useMedPack 0x082768d0: the heal of another soldier */
#define MEDPACK_SELF_SITE    0x08276a05u  /* the same function's self-heal */
#define REPAIR_SITE          0x082761f1u  /* inside BFSoldier::useRepairPack 0x08276100: Armor::heal on the closest hull */
#define DEPOT_HEAL           0x083239d0u  /* SupplyDepot::healSoldier(IPlayerObject*) */
#define DEPOT_REPAIR         0x08323ba0u  /* SupplyDepot::repairVehicle(IPlayerObject*) */

/* The stubs live in this .so's .text; the copied prologue bytes need
 * executable memory: one RWX page, trampolines written at install. */
static uint8_t *g_tramp_page;
static size_t g_tramp_used;

/* addEventToSendQueue's prologue, copied (objdump 0x0812d730):
 *   55              push %ebp
 *   31 c0           xor  %eax,%eax
 *   89 e5           mov  %esp,%ebp
 *   81 ec 48 01 00 00  sub $0x148,%esp
 * (11 bytes; next instruction at 0x0812d73b). */
static const uint8_t AETSQ_ORIG[] = { 0x55, 0x31, 0xc0, 0x89, 0xe5, 0x81, 0xec, 0x48, 0x01, 0x00, 0x00 };
#define AETSQ_LEN 11
#define AETSQ_BACK (ADD_EVENT_SEND_QUEUE + AETSQ_LEN)

/* fireBarrel's prologue (objdump 0x0828aba0), the same shape as
 * sendGameEventToAll's:
 *   55              push %ebp
 *   89 e5           mov  %esp,%ebp
 *   57              push %edi
 *   56              push %esi
 *   53              push %ebx
 * (6 bytes; next instruction at +6). */
static const uint8_t FIRE_ORIG[] = { 0x55, 0x89, 0xe5, 0x57, 0x56, 0x53 };
#define FIRE_LEN 6
#define FIRE_BACK (FIRE_BARREL + FIRE_LEN)

/* sendGameEventToAll's prologue (0x08153b10): the same six bytes. */
static const uint8_t TOALL_ORIG[] = { 0x55, 0x89, 0xe5, 0x57, 0x56, 0x53 };
#define TOALL_LEN 6
#define TOALL_BACK (SEND_EVENT_TO_ALL + TOALL_LEN)

/* addBulletsGivingDamage's prologue (objdump 0x08054910), and
 * handleCollisionForProjectile's (0x08153ba0): the same six bytes as
 * fireBarrel's. */
static const uint8_t HIT_ORIG[] = { 0x55, 0x89, 0xe5, 0x57, 0x56, 0x53 };
#define HIT_LEN 6
#define HIT_BACK (ADD_BULLETS_GIVING_DAMAGE + HIT_LEN)
static const uint8_t IMPACT_ORIG[] = { 0x55, 0x89, 0xe5, 0x57, 0x56, 0x53 };
#define IMPACT_LEN 6
#define IMPACT_BACK (HANDLE_PROJ_COLLISION + IMPACT_LEN)

/* GameServer::_giveDamage 0x0814b870 at 0x0814bd5e (objdump), mid-function,
 * in the loop over the players seated in the damaged object's
 * PlayerControlObject: the eight sector branches (the fall-through at
 * 0x0814bd57 and the seven `jmp 0x814bd5e` at 0x0814bfe3..0x0814c069) all
 * land here, with the sector byte at ebp-0x206, the strength byte (worked
 * out once, before the loop, at 0x0814ba6b) at ebp-0x1f8 and the player's
 * BFPlayer in esi (0x0814bc61). The x87 stack is empty (the next
 * instruction's call needs it so). No branch lands in 0x0814bd5f..62.
 *   a1 2c dc 71 08  mov  0x0871dc2c,%eax   (playerManager; absolute, so it
 *                                          copies as it is)
 * (5 bytes; next instruction at 0x0814bd63.) */
static const uint8_t HITFROM_ORIG[] = { 0xa1, 0x2c, 0xdc, 0x71, 0x08 };
#define HITFROM_LEN 5
#define HITFROM_BACK (HIT_FROM_SITE + HITFROM_LEN)

/* triggerSpecialGameEvent's prologue (objdump 0x081591a0):
 *   55 89 e5 56 53  push %ebp; mov %esp,%ebp; push %esi; push %ebx
 *   81 ec 40 01 00 00  sub $0x140,%esp
 * (11 bytes; next instruction at 0x081591ab). this at [esp+4] at entry, the
 * type at +8, the BFPlayer at +0xc. */
static const uint8_t SPECIAL_ORIG[] = { 0x55, 0x89, 0xe5, 0x56, 0x53, 0x81, 0xec, 0x40, 0x01, 0x00, 0x00 };
#define SPECIAL_LEN 11
#define SPECIAL_BACK (TRIGGER_SPECIAL + SPECIAL_LEN)

/* The spawn screen's choice (sweep entry 14, `spawnPick`). A human's comes as
 * SpawnRequestEvent (0x2f), client to server, handled in
 * GameServer::handleGameEventManagerEvent 0x08135cb0: its jump table
 * (0x086c035c, index 0x2f) lands at 0x08136be7, which gets the connection's
 * player and, for a group byte (event +0xc) that is not 0, stores it in
 * BFPlayer +0x90 (0x08136c1a) and the kit byte (event +0xd) in +0x80
 * (0x08136c33); group 0 zeroes +0x90 alone (0x08136c4a). That case does not
 * call Game::setSpawnGroup (0x0805d990, only a vtable slot). The detour is
 * at 0x08136c12, just after ClientConnection::getPlayer returned: the
 * BFPlayer in eax, the event at ebp+0x10, +0x90 and +0x80 not yet written.
 * No branch lands in 0x08136c13..19 (the jump table's 63 targets and the
 * disassembly's jumps checked).
 *   31 d2           xor  %edx,%edx
 *   8b 4d 10        mov  0x10(%ebp),%ecx
 *   8a 51 0c        mov  0xc(%ecx),%dl
 * (8 bytes, nothing relative; next instruction at 0x08136c1a.) */
static const uint8_t SPAWNREQ_ORIG[] = { 0x31, 0xd2, 0x8b, 0x4d, 0x10, 0x8a, 0x51, 0x0c };
#define SPAWNREQ_LEN 8
#define SPAWNREQ_BACK (SPAWN_REQUEST_SITE + SPAWNREQ_LEN)

/* A bot's choice: ai::AIPlayer::setSpawnGroup 0x085dceb0 and setSpawnKit
 * 0x085dced0 store into the BFPlayer the AIPlayer holds at +0
 * (`mov (%eax),%edx; mov %eax,0x90(%edx)` / `0x80(%edx)`); BotMain calls
 * the first directly (0x0849aa07, 0x0852c728, 0x08631419), the second through
 * the vtable. Both prologues:
 *   55 89 e5 8b 45 08  push %ebp; mov %esp,%ebp; mov 0x8(%ebp),%eax
 * (6 bytes; the AIPlayer at [esp+4] at entry, the value at +8). */
static const uint8_t AISPAWN_ORIG[] = { 0x55, 0x89, 0xe5, 0x8b, 0x45, 0x08 };
#define AISPAWN_LEN 6
/* The heals (sweep entry 13). BFSoldier::useMedPack and useRepairPack keep
 * an ebp frame (`push %ebp; mov %esp,%ebp` and no other write to ebp), so
 * the healer's soldier, `this`, is at ebp+8 at every site.
 *
 * useMedPack 0x08276c6f, the loop's heal of a wounded soldier of the same
 * kind within healDistance (SUP-15): the target in ebx, its arguments
 * already pushed (`push %eax` x2, the negated healFactor, `push %ebx`):
 *   ff 92 d8 00 00 00  call *0xd8(%edx)   (6 bytes, nothing relative;
 *                                         next instruction 0x08276c75)
 * 0x08276a05, the self-heal after the loop (selfHealFactor, the target edi,
 * which is `this`): the same six bytes, next instruction 0x08276a0b.
 * useRepairPack 0x082761f1, after the loop, the closest wounded hull's
 * Armor in ecx (-0x74(%ebp)), repairFactor in edx:
 *   52 51 ff 50 24     push %edx; push %ecx; call *0x24(%eax)
 * (5 bytes, nothing relative; next instruction 0x082761f6.) No branch lands
 * inside any of the three (objdump of both functions). */
static const uint8_t HEALCALL_ORIG[] = { 0xff, 0x92, 0xd8, 0x00, 0x00, 0x00 };
#define HEALCALL_LEN 6
static const uint8_t REPAIR_ORIG[] = { 0x52, 0x51, 0xff, 0x50, 0x24 };
#define REPAIR_LEN 5

/* SupplyDepot::healSoldier and repairVehicle: `55 89 e5 57 56 53`, the
 * fireBarrel prologue (6 bytes). Both are wrapped (a call with the hit
 * points read either side), their two stack arguments copied: this, the
 * object. */
static const uint8_t DEPOT_ORIG[] = { 0x55, 0x89, 0xe5, 0x57, 0x56, 0x53 };
#define DEPOT_LEN 6

/* FireArms::Fire 0x0828a090 at 0x0828a230 (objdump), mid-function: the
 * fakeFire test's fall-through (`cmpb $0,0x295(this)`; `je` to the barrel
 * dispatch at 0x0828a217..22a) and the target of all five dispatch exits
 * (0x0828a625, 6ca, 709, 792, 7d3), so every round passes once; no branch
 * lands in 0x0828a231..235.
 *   83 ec 0c        sub  $0xc,%esp
 *   8b 75 08        mov  0x8(%ebp),%esi
 * (6 bytes, nothing relative; the call at 0x0828a237 is not copied.) Fire's
 * ebp frame is built: this at ebp+8, the IPlayer* (NULL from handleUpdate's
 * auto-fire site) at ebp+0xc, the launch Mat4 copied to ebp-0x58. */
static const uint8_t FAKE_ORIG[] = { 0x83, 0xec, 0x0c, 0x8b, 0x75, 0x08 };
#define FAKE_LEN 6
#define FAKE_BACK (FIRE_POST_FAKE_TEST + FAKE_LEN)

/* The block returns to the section it was entered in (pushsection and
 * popsection): the compiler does not see a section change made here, and
 * with a bare .data at the end it assembled the functions it emitted next
 * into .data, which only an executable-data process (the server's is one)
 * can run. */
__asm__(
".pushsection .text\n"
".globl recorder_stub_event\n"
"recorder_stub_event:\n"          /* jmp'd here from 0x0812d730 */
"  pusha\n"                        /* 32 bytes + pushfl 4: entry [esp] at 36 */
"  pushfl\n"
"  movl  44(%esp), %eax\n"        /* the event ([esp+8] at entry; this at +4) */
"  pushl %eax\n"
"  call  recorder_on_queue_event\n"
"  addl  $4, %esp\n"
"  popfl\n"
"  popa\n"
"  jmp   *recorder_tramp_event\n"
".globl recorder_stub_fire\n"
"recorder_stub_fire:\n"           /* jmp'd here from 0x0828aba0 */
"  pusha\n"
"  pushfl\n"
"  movl  40(%esp), %eax\n"        /* this    ([esp+4] at entry: gcc passes it on the stack) */
"  movl  44(%esp), %edx\n"        /* player  */
"  movl  48(%esp), %ecx\n"        /* Mat4*   */
"  pushl %ecx\n"
"  pushl %edx\n"
"  pushl %eax\n"
"  call  recorder_on_fire\n"
"  addl  $12, %esp\n"
"  popfl\n"
"  popa\n"
"  jmp   *recorder_tramp_fire\n"
".globl recorder_stub_toall\n"
"recorder_stub_toall:\n"          /* jmp'd here from 0x08153b10 */
"  pusha\n"
"  pushfl\n"
"  movl  44(%esp), %eax\n"        /* the event ([esp+8] at entry; this at +4) */
"  pushl %eax\n"
"  call  recorder_on_event\n"
"  addl  $4, %esp\n"
"  popfl\n"
"  popa\n"
"  jmp   *recorder_tramp_toall\n"
".globl recorder_stub_fakefire\n"
"recorder_stub_fakefire:\n"       /* jmp'd here from 0x0828a230, inside Fire's frame */
"  pusha\n"
"  pushfl\n"
"  leal  -0x58(%ebp), %ecx\n"     /* the launch Mat4 */
"  movl  12(%ebp), %edx\n"        /* IPlayer* */
"  movl  8(%ebp), %eax\n"         /* this */
"  pushl %ecx\n"
"  pushl %edx\n"
"  pushl %eax\n"
"  call  recorder_on_fake_fire\n"
"  addl  $12, %esp\n"
"  popfl\n"
"  popa\n"
"  jmp   *recorder_tramp_fakefire\n"
".globl recorder_stub_hit\n"
"recorder_stub_hit:\n"            /* jmp'd here from 0x08054910 */
"  pusha\n"
"  pushfl\n"
"  movl  40(%esp), %eax\n"        /* the BFPlayer (this, [esp+4] at entry) */
"  movl  44(%esp), %edx\n"        /* the stat id */
"  pushl %edx\n"
"  pushl %eax\n"
"  call  recorder_on_hit\n"
"  addl  $8, %esp\n"
"  popfl\n"
"  popa\n"
"  jmp   *recorder_tramp_hit\n"
".globl recorder_stub_hitfrom\n"
"recorder_stub_hitfrom:\n"        /* jmp'd here from 0x0814bd5e, inside _giveDamage's frame */
"  pusha\n"
"  pushfl\n"
"  movzbl -0x1f8(%ebp), %eax\n"   /* strength */
"  movzbl -0x206(%ebp), %edx\n"   /* sector */
"  pushl %eax\n"
"  pushl %edx\n"
"  pushl %esi\n"                  /* the seated player's BFPlayer */
"  call  recorder_on_hit_from\n"
"  addl  $12, %esp\n"
"  popfl\n"
"  popa\n"
"  jmp   *recorder_tramp_hitfrom\n"
".globl recorder_stub_special\n"
"recorder_stub_special:\n"        /* jmp'd here from 0x081591a0 */
"  pusha\n"
"  pushfl\n"
"  movl  44(%esp), %eax\n"        /* the type ([esp+8] at entry) */
"  movl  48(%esp), %edx\n"        /* the BFPlayer ([esp+0xc]) */
"  pushl %edx\n"
"  pushl %eax\n"
"  call  recorder_on_special\n"
"  addl  $8, %esp\n"
"  popfl\n"
"  popa\n"
"  jmp   *recorder_tramp_special\n"
".globl recorder_stub_spawnreq\n"
"recorder_stub_spawnreq:\n"       /* jmp'd here from 0x08136c12, inside the event handler's frame */
"  pusha\n"
"  pushfl\n"
"  movl  0x10(%ebp), %ecx\n"      /* the SpawnRequestEvent */
"  movzbl 0xd(%ecx), %edx\n"      /* kit */
"  pushl %edx\n"
"  movzbl 0xc(%ecx), %edx\n"      /* group */
"  pushl %edx\n"
"  pushl %eax\n"                  /* the BFPlayer getPlayer returned */
"  call  recorder_lnx_spawn_request\n"
"  addl  $12, %esp\n"
"  popfl\n"
"  popa\n"
"  jmp   *recorder_tramp_spawnreq\n"
".globl recorder_stub_aigroup\n"
"recorder_stub_aigroup:\n"        /* jmp'd here from 0x085dceb0 */
"  pusha\n"
"  pushfl\n"
"  movl  44(%esp), %edx\n"        /* the group ([esp+8] at entry) */
"  movl  40(%esp), %eax\n"        /* the AIPlayer ([esp+4]) */
"  pushl %edx\n"
"  pushl %eax\n"
"  call  recorder_lnx_ai_spawn_group\n"
"  addl  $8, %esp\n"
"  popfl\n"
"  popa\n"
"  jmp   *recorder_tramp_aigroup\n"
".globl recorder_stub_aikit\n"
"recorder_stub_aikit:\n"          /* jmp'd here from 0x085dced0 */
"  pusha\n"
"  pushfl\n"
"  movl  44(%esp), %edx\n"        /* the kit */
"  movl  40(%esp), %eax\n"        /* the AIPlayer */
"  pushl %edx\n"
"  pushl %eax\n"
"  call  recorder_lnx_ai_spawn_kit\n"
"  addl  $8, %esp\n"
"  popfl\n"
"  popa\n"
"  jmp   *recorder_tramp_aikit\n"
".globl recorder_stub_medpack_other\n"
"recorder_stub_medpack_other:\n"  /* jmp'd here from 0x08276c6f, inside useMedPack's frame */
"  pusha\n"
"  pushfl\n"
"  pushl %ebx\n"                  /* the soldier healed */
"  pushl 8(%ebp)\n"               /* the medic's soldier */
"  call  recorder_on_medpack\n"
"  addl  $8, %esp\n"
"  popfl\n"
"  popa\n"
"  jmp   *recorder_tramp_medpack_other\n"
".globl recorder_stub_medpack_self\n"
"recorder_stub_medpack_self:\n"   /* jmp'd here from 0x08276a05 */
"  pusha\n"
"  pushfl\n"
"  pushl %edi\n"                  /* the medic himself */
"  pushl 8(%ebp)\n"
"  call  recorder_on_medpack\n"
"  addl  $8, %esp\n"
"  popfl\n"
"  popa\n"
"  jmp   *recorder_tramp_medpack_self\n"
".globl recorder_stub_repair\n"
"recorder_stub_repair:\n"         /* jmp'd here from 0x082761f1, inside useRepairPack's frame */
"  pusha\n"
"  pushfl\n"
"  pushl %ecx\n"                  /* the hull's Armor */
"  pushl 8(%ebp)\n"               /* the engineer's soldier */
"  call  recorder_on_repair\n"
"  addl  $8, %esp\n"
"  popfl\n"
"  popa\n"
"  jmp   *recorder_tramp_repair\n"
/* The depot's two are wrapped, as the impact stub is: hit points read
 * before, the original called with this and the object, then compared. */
".globl recorder_stub_depot_heal\n"
"recorder_stub_depot_heal:\n"     /* jmp'd here from 0x083239d0 */
"  pushl %ebp\n"
"  movl  %esp, %ebp\n"
"  pushl 0x0c(%ebp)\n"
"  call  recorder_on_depot_begin\n"
"  addl  $4, %esp\n"
"  pushl 0x0c(%ebp)\n"
"  pushl 0x08(%ebp)\n"
"  call  *recorder_tramp_depot_heal\n"
"  addl  $8, %esp\n"
"  pushl %eax\n"
"  pushl 0x0c(%ebp)\n"
"  pushl 0x08(%ebp)\n"
"  call  recorder_on_depot_end\n"
"  addl  $8, %esp\n"
"  popl  %eax\n"
"  popl  %ebp\n"
"  ret\n"
".globl recorder_stub_depot_repair\n"
"recorder_stub_depot_repair:\n"   /* jmp'd here from 0x08323ba0 */
"  pushl %ebp\n"
"  movl  %esp, %ebp\n"
"  pushl 0x0c(%ebp)\n"
"  call  recorder_on_depot_begin\n"
"  addl  $4, %esp\n"
"  pushl 0x0c(%ebp)\n"
"  pushl 0x08(%ebp)\n"
"  call  *recorder_tramp_depot_repair\n"
"  addl  $8, %esp\n"
"  pushl %eax\n"
"  pushl 0x0c(%ebp)\n"
"  pushl 0x08(%ebp)\n"
"  call  recorder_on_depot_end\n"
"  addl  $8, %esp\n"
"  popl  %eax\n"
"  popl  %ebp\n"
"  ret\n"
/* handleCollisionForProjectile is wrapped, not entered: the recorder reads
 * the round at entry, calls the original with a copy of its eight stack
 * arguments (this at ebp+8, projectile +0xc, other +0x10, normal +0x14,
 * velocity +0x18, contact +0x1c, the two ints +0x20 and +0x24; the
 * function's own prologue reads 0x14(%ebp) and 0x1c(%ebp) as normal and
 * contact) and writes the line when it returns, knowing whether a hit was
 * credited inside. The caller sees a cdecl call: ebx, esi, edi and ebp kept,
 * eax returned. */
".globl recorder_stub_impact\n"
"recorder_stub_impact:\n"         /* jmp'd here from 0x08153ba0 */
"  pushl %ebp\n"
"  movl  %esp, %ebp\n"
"  pushfl\n"
"  pushl 0x1c(%ebp)\n"            /* contact */
"  pushl 0x10(%ebp)\n"            /* other */
"  pushl 0x0c(%ebp)\n"            /* projectile */
"  call  recorder_on_impact_begin\n"
"  addl  $12, %esp\n"
"  popfl\n"
"  pushl 0x24(%ebp)\n"
"  pushl 0x20(%ebp)\n"
"  pushl 0x1c(%ebp)\n"
"  pushl 0x18(%ebp)\n"
"  pushl 0x14(%ebp)\n"
"  pushl 0x10(%ebp)\n"
"  pushl 0x0c(%ebp)\n"
"  pushl 0x08(%ebp)\n"
"  call  *recorder_tramp_impact\n"
"  addl  $32, %esp\n"
"  pushl %eax\n"
"  call  recorder_on_impact_end\n"
"  popl  %eax\n"
"  popl  %ebp\n"
"  ret\n"
".popsection\n"
".pushsection .data\n"
".globl recorder_tramp_event\n"
".align 4\n"
"recorder_tramp_event: .long 0\n"
".globl recorder_tramp_fire\n"
".align 4\n"
"recorder_tramp_fire: .long 0\n"
".globl recorder_tramp_toall\n"
".align 4\n"
"recorder_tramp_toall: .long 0\n"
".globl recorder_tramp_fakefire\n"
".align 4\n"
"recorder_tramp_fakefire: .long 0\n"
".globl recorder_tramp_hit\n"
".align 4\n"
"recorder_tramp_hit: .long 0\n"
".globl recorder_tramp_impact\n"
".align 4\n"
"recorder_tramp_impact: .long 0\n"
".globl recorder_tramp_hitfrom\n"
".align 4\n"
"recorder_tramp_hitfrom: .long 0\n"
".globl recorder_tramp_special\n"
".align 4\n"
"recorder_tramp_special: .long 0\n"
".globl recorder_tramp_spawnreq\n"
".align 4\n"
"recorder_tramp_spawnreq: .long 0\n"
".globl recorder_tramp_aigroup\n"
".align 4\n"
"recorder_tramp_aigroup: .long 0\n"
".globl recorder_tramp_aikit\n"
".align 4\n"
"recorder_tramp_aikit: .long 0\n"
".globl recorder_tramp_medpack_other\n"
".align 4\n"
"recorder_tramp_medpack_other: .long 0\n"
".globl recorder_tramp_medpack_self\n"
".align 4\n"
"recorder_tramp_medpack_self: .long 0\n"
".globl recorder_tramp_repair\n"
".align 4\n"
"recorder_tramp_repair: .long 0\n"
".globl recorder_tramp_depot_heal\n"
".align 4\n"
"recorder_tramp_depot_heal: .long 0\n"
".globl recorder_tramp_depot_repair\n"
".align 4\n"
"recorder_tramp_depot_repair: .long 0\n"
".popsection\n"
);

extern char recorder_stub_event;
extern char recorder_stub_fire;
extern char recorder_stub_toall;
extern char recorder_stub_fakefire;
extern uint32_t recorder_tramp_event;
extern uint32_t recorder_tramp_fire;
extern uint32_t recorder_tramp_toall;
extern uint32_t recorder_tramp_fakefire;
extern char recorder_stub_hit;
extern char recorder_stub_impact;
extern uint32_t recorder_tramp_hit;
extern uint32_t recorder_tramp_impact;
extern char recorder_stub_hitfrom;
extern char recorder_stub_special;
extern uint32_t recorder_tramp_hitfrom;
extern uint32_t recorder_tramp_special;
extern volatile int g_hitfrom_hooked, g_special_hooked;   /* core */
extern char recorder_stub_spawnreq;
extern char recorder_stub_aigroup;
extern char recorder_stub_aikit;
extern uint32_t recorder_tramp_spawnreq;
extern uint32_t recorder_tramp_aigroup;
extern uint32_t recorder_tramp_aikit;

/* The spawn choice's hooks (above): what the player held before the write,
 * read here, and the line written by the core when it changed. */
extern void recorder_spawn_pick(uint32_t bf, int32_t group, int32_t kit, int32_t was_group, int32_t was_kit);
#define BF_SPAWN_GROUP_OFF 0x90u   /* BFPlayer: the chosen group (spawnPlayer 0x0814c9f7) */
#define BF_SPAWN_KIT_OFF   0x80u   /* BFPlayer: the chosen kit (spawnPlayer 0x0814cedb) */
#define LNX_GAME_THREAD_ENTRY __attribute__((force_align_arg_pointer))

static void spawn_choice(uint32_t bf, int32_t group, int32_t kit, int is_group, int is_kit)
{
    int32_t was[2];
    if (bf < 0x1000u || !lnxded_safe_read(&was[0], 4, bf + BF_SPAWN_GROUP_OFF)
        || !lnxded_safe_read(&was[1], 4, bf + BF_SPAWN_KIT_OFF)) return;
    recorder_spawn_pick(bf, is_group ? group : was[0], is_kit ? kit : was[1], was[0], was[1]);
}

LNX_GAME_THREAD_ENTRY void recorder_lnx_spawn_request(uint32_t bf, uint32_t group, uint32_t kit)
{
    spawn_choice(bf, (int32_t)group, (int32_t)kit, 1, 1);
}

static uint32_t ai_player_bf(uint32_t ai)
{
    uint32_t bf = 0;
    return ai >= 0x1000u && lnxded_safe_read(&bf, 4, ai) ? bf : 0;
}

LNX_GAME_THREAD_ENTRY void recorder_lnx_ai_spawn_group(uint32_t ai, int32_t group)
{
    spawn_choice(ai_player_bf(ai), group, 0, 1, 0);
}

LNX_GAME_THREAD_ENTRY void recorder_lnx_ai_spawn_kit(uint32_t ai, int32_t kit)
{
    spawn_choice(ai_player_bf(ai), 0, kit, 0, 1);
}
extern char recorder_stub_medpack_other, recorder_stub_medpack_self, recorder_stub_repair;
extern char recorder_stub_depot_heal, recorder_stub_depot_repair;
extern uint32_t recorder_tramp_medpack_other, recorder_tramp_medpack_self, recorder_tramp_repair;
extern uint32_t recorder_tramp_depot_heal, recorder_tramp_depot_repair;

/* A trampoline in the RWX page: the copied bytes, then a jmp back. */
static int build_trampoline(const void *orig_bytes, size_t len, uintptr_t back_to,
                            uintptr_t *out)
{
    if (!g_tramp_page) {
        g_tramp_page = mmap(0, 4096, PROT_READ | PROT_WRITE | PROT_EXEC,
                            MAP_PRIVATE | MAP_ANONYMOUS, -1, 0);
        if (g_tramp_page == MAP_FAILED) { g_tramp_page = 0; return 0; }
    }
    uintptr_t at = (uintptr_t)g_tramp_page + g_tramp_used;
    if (g_tramp_used + len + 5 > 4096) return 0;
    memcpy((void *)at, orig_bytes, len);
    uint8_t jmp[5];
    jmp[0] = 0xe9;
    int32_t rel = (int32_t)(back_to - (at + len + 5));
    memcpy(jmp + 1, &rel, 4);
    memcpy((void *)(at + len), jmp, 5);
    g_tramp_used += len + 5;
    *out = at;
    return 1;
}

/* Detour `site` to `stub`: check that the site still holds `expected`,
 * build the trampoline (`orig_bytes`, then a jmp to `back_to`) and write a
 * 5-byte jmp over the site. 0, with the site untouched, when the bytes do
 * not match. */
/* `tramp_global` is the pointer the stub jumps through: it is live before
 * the site is patched (the constructor runs before any game thread, but a
 * stub jumping through a null pointer is the w32 port's first crash). */
static int install_detour(uintptr_t site, const uint8_t *expected, size_t len,
                          void *stub, const uint8_t *orig_bytes, uintptr_t back_to,
                          uint32_t *tramp_global)
{
    uint8_t have[16];
    if (!lnxded_safe_read(have, len, site) || memcmp(have, expected, len) != 0) {
        fprintf(stderr, "recorder: %08lx is not the expected code, detour skipped\n",
                (unsigned long)site);
        return 0;
    }
    uintptr_t tramp = 0;
    if (!build_trampoline(orig_bytes, len, back_to, &tramp)) return 0;
    *tramp_global = (uint32_t)tramp;
    uint8_t jmp[5];
    jmp[0] = 0xe9;
    int32_t rel = (int32_t)((uintptr_t)stub - (site + 5));
    memcpy(jmp + 1, &rel, 4);
    if (!lnxded_patch_write(site, jmp, 5)) {
        fprintf(stderr, "recorder: patch at %08lx failed\n", (unsigned long)site);
        return 0;
    }
    {
        uint8_t back[5] = {};
        lnxded_safe_read(back, 5, site);
        fprintf(stderr, "recorder: %08lx now %02x %02x %02x %02x %02x (stub %p)\n",
                (unsigned long)site, back[0], back[1], back[2], back[3], back[4], stub);
    }
    return 1;
}

/* The eleven inline detours, each on its own: a site that fails its byte
 * check is skipped and the others still go in. Always returns 1. */
static int lnxded_install_detours(void)
{
    if (install_detour(ADD_EVENT_SEND_QUEUE, AETSQ_ORIG, AETSQ_LEN,
                       &recorder_stub_event, AETSQ_ORIG, AETSQ_BACK, &recorder_tramp_event)) {
        g_hook_active = 1;
        fprintf(stderr, "recorder: event queue hooked at %08x\n", (unsigned)ADD_EVENT_SEND_QUEUE);
    }
    if (install_detour(SEND_EVENT_TO_ALL, TOALL_ORIG, TOALL_LEN,
                       &recorder_stub_toall, TOALL_ORIG, TOALL_BACK, &recorder_tramp_toall))
        fprintf(stderr, "recorder: sendGameEventToAll hooked at %08x\n", (unsigned)SEND_EVENT_TO_ALL);
    if (install_detour(FIRE_BARREL, FIRE_ORIG, FIRE_LEN,
                       &recorder_stub_fire, FIRE_ORIG, FIRE_BACK, &recorder_tramp_fire))
        fprintf(stderr, "recorder: fireBarrel hooked at %08x\n", (unsigned)FIRE_BARREL);
    if (install_detour(FIRE_POST_FAKE_TEST, FAKE_ORIG, FAKE_LEN,
                       &recorder_stub_fakefire, FAKE_ORIG, FAKE_BACK, &recorder_tramp_fakefire))
        fprintf(stderr, "recorder: Fire's fake rounds hooked at %08x\n", (unsigned)FIRE_POST_FAKE_TEST);
    /* The hit detour also feeds the impacts' dmg, so it goes in when either
     * record is on; neither goes in with both keys 0. */
    if ((g_rec_hits || g_rec_impacts) && install_detour(ADD_BULLETS_GIVING_DAMAGE, HIT_ORIG, HIT_LEN,
                       &recorder_stub_hit, HIT_ORIG, HIT_BACK, &recorder_tramp_hit))
        fprintf(stderr, "recorder: addBulletsGivingDamage hooked at %08x\n", (unsigned)ADD_BULLETS_GIVING_DAMAGE);
    if (g_rec_impacts && install_detour(HANDLE_PROJ_COLLISION, IMPACT_ORIG, IMPACT_LEN,
                       &recorder_stub_impact, IMPACT_ORIG, IMPACT_BACK, &recorder_tramp_impact))
        fprintf(stderr, "recorder: handleCollisionForProjectile hooked at %08x\n", (unsigned)HANDLE_PROJ_COLLISION);
    /* Every player's hit direction and refill, bots' too; the queue's
     * copies (one connection's, no player named) stop once these are in. */
    if (install_detour(HIT_FROM_SITE, HITFROM_ORIG, HITFROM_LEN,
                       &recorder_stub_hitfrom, HITFROM_ORIG, HITFROM_BACK, &recorder_tramp_hitfrom)) {
        g_hitfrom_hooked = 1;
        fprintf(stderr, "recorder: _giveDamage's hit sector hooked at %08x\n", (unsigned)HIT_FROM_SITE);
    }
    if (install_detour(TRIGGER_SPECIAL, SPECIAL_ORIG, SPECIAL_LEN,
                       &recorder_stub_special, SPECIAL_ORIG, SPECIAL_BACK, &recorder_tramp_special)) {
        g_special_hooked = 1;
        fprintf(stderr, "recorder: triggerSpecialGameEvent hooked at %08x\n", (unsigned)TRIGGER_SPECIAL);
    }
    /* The spawn screen's choice, a human's and a bot's (`spawnPick`). */
    if (install_detour(SPAWN_REQUEST_SITE, SPAWNREQ_ORIG, SPAWNREQ_LEN,
                       &recorder_stub_spawnreq, SPAWNREQ_ORIG, SPAWNREQ_BACK, &recorder_tramp_spawnreq))
        fprintf(stderr, "recorder: SpawnRequest hooked at %08x\n", (unsigned)SPAWN_REQUEST_SITE);
    if (install_detour(AI_SET_SPAWN_GROUP, AISPAWN_ORIG, AISPAWN_LEN,
                       &recorder_stub_aigroup, AISPAWN_ORIG, AI_SET_SPAWN_GROUP + AISPAWN_LEN, &recorder_tramp_aigroup))
        fprintf(stderr, "recorder: AIPlayer::setSpawnGroup hooked at %08x\n", (unsigned)AI_SET_SPAWN_GROUP);
    if (install_detour(AI_SET_SPAWN_KIT, AISPAWN_ORIG, AISPAWN_LEN,
                       &recorder_stub_aikit, AISPAWN_ORIG, AI_SET_SPAWN_KIT + AISPAWN_LEN, &recorder_tramp_aikit))
        fprintf(stderr, "recorder: AIPlayer::setSpawnKit hooked at %08x\n", (unsigned)AI_SET_SPAWN_KIT);
    /* Heals and repairs (sweep entry 13): each site on its own. */
    if (install_detour(MEDPACK_OTHER_SITE, HEALCALL_ORIG, HEALCALL_LEN, &recorder_stub_medpack_other,
                       HEALCALL_ORIG, MEDPACK_OTHER_SITE + HEALCALL_LEN, &recorder_tramp_medpack_other))
        fprintf(stderr, "recorder: useMedPack's heal hooked at %08x\n", (unsigned)MEDPACK_OTHER_SITE);
    if (install_detour(MEDPACK_SELF_SITE, HEALCALL_ORIG, HEALCALL_LEN, &recorder_stub_medpack_self,
                       HEALCALL_ORIG, MEDPACK_SELF_SITE + HEALCALL_LEN, &recorder_tramp_medpack_self))
        fprintf(stderr, "recorder: useMedPack's self-heal hooked at %08x\n", (unsigned)MEDPACK_SELF_SITE);
    if (install_detour(REPAIR_SITE, REPAIR_ORIG, REPAIR_LEN, &recorder_stub_repair,
                       REPAIR_ORIG, REPAIR_SITE + REPAIR_LEN, &recorder_tramp_repair))
        fprintf(stderr, "recorder: useRepairPack's repair hooked at %08x\n", (unsigned)REPAIR_SITE);
    if (install_detour(DEPOT_HEAL, DEPOT_ORIG, DEPOT_LEN, &recorder_stub_depot_heal,
                       DEPOT_ORIG, DEPOT_HEAL + DEPOT_LEN, &recorder_tramp_depot_heal))
        fprintf(stderr, "recorder: SupplyDepot::healSoldier hooked at %08x\n", (unsigned)DEPOT_HEAL);
    if (install_detour(DEPOT_REPAIR, DEPOT_ORIG, DEPOT_LEN, &recorder_stub_depot_repair,
                       DEPOT_ORIG, DEPOT_REPAIR + DEPOT_LEN, &recorder_tramp_depot_repair))
        fprintf(stderr, "recorder: SupplyDepot::repairVehicle hooked at %08x\n", (unsigned)DEPOT_REPAIR);
    return 1;
}

/* --- the target table ------------------------------------------------------ */

extern void recorder_on_event(uint32_t ev);
extern void recorder_on_queue_event(uint32_t ev);
extern void recorder_on_fire(uint32_t fire_arms, uint32_t player, uint32_t mat4_addr);
extern void recorder_on_fake_fire(uint32_t fire_arms, uint32_t player, uint32_t mat4_addr);
extern void recorder_on_hit(uint32_t bf, uint32_t tid);
extern void recorder_on_impact_begin(uint32_t proj, uint32_t other, uint32_t contact);
extern void recorder_on_impact_end(void);
extern void recorder_on_hit_from(uint32_t bf, uint32_t sector, uint32_t strength);
extern void recorder_on_special(uint32_t type, uint32_t bf);

const struct rec_target lnxded_target = {
    .name = "lnxded",
    .code_lo = 0x0804ba40u,             /* .text, 0x6641f0 bytes */
    .code_hi = 0x086afc30u,
    .header_plus = "server-replay-recorder/5",   /* /5: campaign fallback and custom mod version */
    .header_version = 5,

    .object_manager_ptr = 0x0871dc24u,  /* dice::ref2::world::objectManager */
    .player_manager_ptr = 0x0871dc2cu,  /* dice::ref2::world::playerManager */
    .template_manager_ptr = 0x0871dc28u, /* dice::ref2::world::objectTemplateManager */
    .setup_ptr = 0x08716b64u,           /* dice::bf::setup (its +0x410 is the EventLogger, not the score manager) */
    .score_manager_ptr = 0x0871bb58u,   /* dice::ref2::world::scoreManager */

    /* vtable symbols; a gcc vptr holds symbol + 8 (first virtual entry). */
    .vt_rot_bundle = 0x08724e08u,       /* RotationalBundle: turret, propeller, gun mount */
    .vt_engine = 0x0872bc68u,           /* Engine (extends RotationalBundle) */
    .vt_soldier = 0x0872f048u,          /* BFSoldier */
    .vt_phys_engine = 0x0872d608u,      /* PhysicsEngine */
    .vt_score_manager = 0x0871c008u,    /* ScoreManager */

    /* The registered-objects map (ObjectManager::registerObject 0x0819b4a0)
     * is an old SGI-STL _Rb_tree at om+0x94: header-node pointer at om+0x94,
     * node count at om+0x98. A node: parent +4, left +8, right +0xc; value
     * pair key +0x10, IObject* +0x14. */
    .map_head_off = 0x94u,
    .map_count_off = 0x98u,
    .node_leftmost_off = 8u,            /* header.left */
    .node_parent_off = 4u,
    .node_left_off = 8u,
    .node_right_off = 0xcu,
    .node_key_off = 0x10u,
    .node_value_off = 0x14u,
    .node_isnil_off = 0u,               /* SGI: no nil byte, header compares */

    .min_addr = 0x1000u,
    .min_tmpl_addr = 0x1000u,
    .obj_flags_off = 0x04u,             /* BObject<IObject>::updateFlags 0x081931c0 */
    .obj_id_off = 0x48u,                /* registered-map key (= gid) */
    .obj_tmpl_off = 0x4cu,              /* BObject<IObject> ctor 0x08191480 */
    .obj_mat_off = 0x74u,               /* Mat4: rows a,b,c then position */
    .tmpl_id_off = 0x10u,               /* ObjectTemplate::getId 0x0816af60 */

    /* stage 3 */
    .obj_parent_off = 0x50u,            /* getRootParent 0x0818d4b0 */
    .obj_compmap_off = 0xb8u,           /* the component map (rb-tree) */
    .armor_iid = 0xc4a4u,               /* Armor's key there (queryComponent 0x08193fd0) */
    .armor_hp_off = 0x38u,              /* Armor::getHitPoints 0x08173f30 */
    .armor_maxhp_off = 0x3cu,           /* getMaxHitPoints 0x08173f20 */
    .armor_crit_off = 0xf0u,            /* getCriticalDamage 0x081741b0 */
    .armor_lasthit_off = 0x14u,         /* getLastHitPlayer 0x081740d0 */
    .eng_pe_off = 0x60u,                /* Engine: PhysicsEngine* (Engine::init 0x0823e110) */
    .pe_revs_off = 0xa0u,               /* PhysicsEngine::updatePhysics 0x0824cbb0 */
    .pe_gear_off = 0xbcu,               /* PhysicsEngine ctor sets 1 */
    .eng_flags_off = 0x142u,            /* running byte +0x142, disabled +0x143 (Engine::handleMessage 0x0823e730; live-verified) */
    .eng_throttle_off = 0x124u,         /* roll-axis input, Engine::handlePlayerInput 0x0823e5e0 (verified) */
    .sol_lower_off = 0x2b4u,            /* getAnimationState 0x0826d060 */
    .sol_upper_off = 0x2f8u,            /* the same, machine 1: +0x2b4 + 0x44 */
    .sol_item_off = 0x3b8u,             /* getActiveItemIndex 0x0827f920 */
    .sol_bits_off = 0x3e6u,             /* getStateBits 0x0827e1c0 */
    .pm_list_off = 0xcu,                /* GameServer::updateGameLogic 0x081505c0 */
    .pl_node_player_off = 8u,           /* a list node: next +0, BFPlayer* +8 */
    .bf_id_off = 0x58u,                 /* getId 0x080560e0; +0xc is the player's
                                         * network id, createPlayer's next field */
    .bf_name_off = 0x44u,               /* getName 0x08056070 */
    .bf_ai_off = 0x78u,                 /* getIsAIPlayer 0x08056120 */
    .bf_team_off = 0x7cu,               /* setTeam 0x080556b0 */
    .bf_veh_off = 0x68u,                /* createPlayer 0x0812d080's event fields */
    .bf_cam_off = 0x74u,                /* the event's cameraNetworkID: the free camera */
    .kit_class_id = 0x9493u,            /* BFSoldierTemplate::getClassID 0x0827fc80 (template vptr+0xc) */
    .kit_getkit_slot = 0x17cu,          /* BFSoldier's getKit vtable slot */
    .om_get_slot1 = 0x20u,              /* objectManager lookup vslots */
    .om_get_slot2 = 0x24u,
    .vt_soldier_tmpl = 0x0872eec8u,     /* BFSoldierTemplate (symbol 0x0872eec0 + 8): the only vtable whose getClassID (0x0827fc80) answers kit_class_id */
    .sol_kitid_off = 0x408u,            /* BFSoldier::getKitId 0x0827f910 = the vslot 0x17c call: mov 0x408(%eax),%eax */
    .om_objmap1_off = 0x48u,            /* ObjectManager::getObjectFromGrid 0x0819d310 (vslot 0x20): map<uint, IObject*> find at om+0x48 */
    .om_objmap2_off = 0x60u,            /* getObjectFromNoCollisionGrid 0x0819d350 (vslot 0x24): the same at om+0x60 */
    .score_base_off = 0x10u,            /* getTeamScore 0x081616c0 */
    .score_stride_off = 0x50u,          /* the same: this + 0x10 + team * 0x50 */
    .score_tickets_off = 0x48u,         /* TeamScore::setTickets 0x081610a0 */
    /* ScoreManager's points: getDeath 0x08163840 +0x3c, getKill 0x08163860
     * +0x40, getTK 0x081638a0 +0x44, getCapture 0x08163880 +0x48, getAttack
     * 0x081638c0 +0x4c, getDefence 0x081638e0 +0x50, getObjective 0x08163900
     * +0x54, getObjectiveTK 0x08163920 +0x58 (each a mov 32); scoreEvent
     * 0x081617c0 adds them to BFPlayer+0xc0 as i32 (the kill at 0x0816198a) */
    .sm_points_off = 0x3cu,
    .sm_winner_off = 0x5cu,             /* getWinner 0x08163950: mov 0x5c(%eax),%al */
    .sm_victory_off = 0x5du,            /* getVictoryType 0x08163960: mov 0x5d(%eax),%al */
    /* The GameSpy player report, bfPlayersCallback 0x0804d3f0: kills +0xa4
     * (0x0804d485), deaths +0xa0 (0x0804d497), score +0xc0 (0x0804d4ae),
     * ping +0x94 (0x0804d4c5); giveMedal 0x081533f0 increments +0xe8,
     * +0xec, +0xf0 as i32 (ledger ROUND-9) */
    .bf_score_off = 0xc0u,
    .bf_kills_off = 0xa4u,
    .bf_deaths_off = 0xa0u,
    .bf_ping_off = 0x94u,
    .bf_medals_off = 0xe8u,
    .setup_level_off = 0x23cu,          /* Setup::getCurrentLevel 0x080bfeb0 */
    .setup_gpm_off = 0x240u,            /* the gpm enum beside it (stringToGPM 0x08060620 gives its values) */
    .setup_mod_off = 0x380u,           /* second ServerInfoEvent string (copied at 0x0813838d) */
    .setup_campaign_mod_off = 0x244u,  /* Setup::setCurrentLevel copies CampaignEntry+8 at 0x080bfdae */
    .setup_mod_version_off = 0x38cu,   /* Setup::getCustomGameVersion 0x080c9370 */
    .fa_fake_off = 0x295u,              /* FireArms::setFakeFire 0x0828e310 writes it; Fire tests it at 0x0828a217 */
    .game_ptr_addr = 0x0870d918u,       /* dice::bf::game, which fireBarrel loads at 0x0828b83b */
    .game_input_index_off = 0x68u,      /* Game::getCurrentInputIndex 0x080617f0, GameServer vtable +0xa0 */
    .get_bf_player_addr = 0x08052ac0u,  /* getBFPlayer(IPlayer*) */
    .get_root_parent_addr = 0x0818d4b0u, /* getRootParent(ICompositeObject const*) */
    /* handleCollisionForProjectile 0x08153ba0 (ledger IMP-9): the drawDebug
     * line's start is the round's +0x134 (fireBarrel writes it from the
     * barrel at 0x0828b50d, HFD-4), its end contact + the round's vt+0x38
     * (BCompositeObject::getAbsolutePosition 0x08164380, at 0x081548a2);
     * owner +0x108 (fireBarrel 0x0828b4e3: IPlayer vt+0x48, BFPlayer::getId
     * 0x080560e0) and stat id +0x140 (0x0828b582) are what it passes on. */
    .proj_owner_off = 0x108u,
    .proj_origin_off = 0x134u,
    .proj_stat_off = 0x140u,
    .proj_pos_slot = 0x38u,

    /* the tick capture (README "How it captures"; ledger P-3, P-4, AI-136) */
    .gs_simulate_slot = 0x0871b228u,    /* vtable for GameServer 0x0871b0e0 + 8 + 0x140, in .data */
    .gs_simulate_fn = 0x0815c2a0u,      /* GameServer::simulateFrame(float) */
    /* Every DestroyObjectEvent (0x06) a client is sent is built in it, one
     * per connection; it has no direct caller (ledger J-6). */
    .gs_destroy_slot = 0x0871b13cu,     /* vtable for GameServer 0x0871b0e0 + 8 + 0x54, in .data */
    .gs_destroy_fn = 0x08131a20u,       /* GameServer::destroyObject(IObject*) */
    /* Every chat line passes it once, whole: a client's when its last piece
     * has arrived (StringManager::processReceivedEvent 0x0815d580 calls the
     * slot), the server's own from GameServer::say 0x08139cb0. It queues the
     * line on each receiving connection, never the sender's, and those send
     * it in pieces (README "Chat"). No direct caller. */
    .gs_chat_slot = 0x0871b20cu,        /* vtable for GameServer 0x0871b0e0 + 8 + 0x124, in .data */
    .gs_chat_fn = 0x08134a70u,          /* GameServer::handleChatMessage(ChatMessage const&) */
    /* ChatMessage, as StringManager::addStringMsg 0x0815d280 builds one */
    .cm_target_off = 0x0u,              /* handleChatMessage sends to the sender's side alone when it is 0 */
    .cm_text_off = 0x4u,
    .cm_len_off = 0x48u,
    .cm_sender_off = 0x4cu,
    .sol_aim_pitch_off = 0x284u,        /* BFSoldierNetworkable::updateStateMask 0x082224e0 -> record +0x68 */
    .sol_aim_twist_off = 0x288u,        /* -> record +0x6c */
    .bf_ctrl_off = 0x4cu,               /* BFPlayer::getVehicle 0x080560c0 */
    .bf_seat_off = 0x54u,               /* BFPlayer::setVehicle 0x08052310 stores its int here */
    .bf_trig_off = 0x148u,              /* GameServer::checkPlayerTriggers 0x0814f2c0: +0x148 fire, +0x149 altfire */
    .anim_asm_ptr = 0x0873fc9cu,        /* dice::anim::activeAnimationStateMachine */
    .asm_states_off = 0x10u,            /* AnimationStateMachine::getState 0x083285b0 */
    .asm_names_off = 0x41cu,            /* AnimationStateMachine::findState 0x08328610 */
    .state_flags_off = 0x24u,           /* AnimationStateMachineInstance::getCurrentStateFlags 0x0832b110 */
    .state_clips_off = 0xf4u,           /* AnimationState::addAnimation 0x08329630: vector<AnimationInfo>, 12 bytes, animation first */
    .state_rnd_off = 0x0cu,             /* AnimationState::update 0x08329f00 (names +0xc, indices +0x18); +0xd4 is addIdle's */
    .vt_control_point = 0x0872f948u,    /* vtable for ControlPoint 0x0872f940 + 8 */
    .cp_team_off = 0x174u,              /* ControlPoint::setTeam 0x08284490 */
    .cpt_name_off = 0x1e4u,             /* controlPointName's setter 0x08309c90 */
    /* The capture law's own fields (AI-100, NET-16; the ctor 0x082839a0
     * stores the template +0x164, timers +0x168/+0x16c, getting team 0
     * +0x170, state 1 +0x17c). gettingControl 0x08283f20: state 3, +0x16c
     * -= dt, +0x170 = team; losingControl 0x08284030: state 2, +0x168 -=
     * dt; gotControl 0x08283f70 / control 0x08283fe0: state 4, +0x16c =
     * template +0x1f4, +0x168 = template +0x1f8; lostControl 0x08284090:
     * state 1. */
    .cp_state_off = 0x17cu,
    .cp_tmpl_off = 0x164u,
    .cp_lose_off = 0x168u,
    .cp_get_off = 0x16cu,
    .cp_getting_off = 0x170u,
    .cpt_get_off = 0x1f4u,              /* timeToGetControl: what +0x16c is reset to */
    .cpt_lose_off = 0x1f8u,             /* timeToLoseControl: what +0x168 is reset to */
    .vt_projectile = 0x0873f2c8u,       /* vtable for Projectile 0x0873f2c0 + 8 */
    /* A weapon's projectile pool, what CreateMultipleObjectsEvent (0x05)
     * announces: FireArms::initProjectilePool 0x08287a80, run by both
     * FireArms ctors, keeps GameServer::spawnMultipleObjects' objects in the
     * vector at +0x1d8 and its count at +0x1e4 (getNumProjectiles
     * 0x08288030); the template is +0x194. */
    .vt_fire_arms = 0x08730da8u,        /* vtable for FireArms 0x08730da0 + 8 */
    .vt_hand_fire_arms = 0x087318c8u,   /* vtable for HandFireArms 0x087318c0 + 8 */
    .fa_proj_tmpl_off = 0x194u,
    .fa_pool_off = 0x1d8u,
    .fa_pool_count_off = 0x1e4u,
    .bm_iface_ptr = 0x0874ffe8u,        /* IBotManager::instance */
    .vt_bot_manager = 0x0874f768u,      /* vtable for BotManager 0x0874f760 + 8 */
    .bm_iface_adj = 4u,                 /* the IBotManager thunks adjust this by -4 (0x0849cc40) */
    .bm_pid_table_off = 0x38u,          /* BotManager::getBotFromPlayerId 0x0849c460 */
    .bm_bots_off = 0x20u,               /* BotManager::getBotFromId 0x08498f80 */
    .bot_lod_off = 0x10u,               /* BotMain::getLodLevel 0x0852c7f0 */
    .bot_active_beh_idx_off = 0x4cu,    /* BotMain::getActiveBehaviour 0x08525fd0 */
    .bot_behaviours_off = 0x70u,
    .bot_change_target_off = 0x198u,    /* BotMain::setChangeTarget 0x0852e8d0 */
    .information_manager_ptr = 0x087beee0u, /* dice::bf::ai::informationManager */
    .om_register_slot = 0x087204e0u,    /* vtable for ObjectManager 0x08720400 + 8 + 0xd8, in .data */
    .om_register_fn = 0x0819b4a0u,      /* ObjectManager::registerObject */
    .om_unregister_slot = 0x087204e4u,  /* + 0xdc */
    .om_unregister_fn = 0x0819b530u,    /* ObjectManager::unregisterObject (erases by obj+0x48) */
    /* The flag carrier: Flag::handlePickup 0x08291d70 sets BFPlayer+0x13c
     * to 1, Flag::handleDrop 0x08291df0 to 0 (ledger CTF-2, CTF-3). */
    .bf_flag_off = 0x13cu,
    /* The held weapon's magazines (sweep entry 11): BFSoldier::getItem
     * 0x08278b30 reads the item ids at +0x3ac/+0x3b0, getWeaponFromId
     * 0x0827d080 the weapons at +0x110/+0x114 (getWeapons 0x0827f8f0:
     * this + 0x110) matched on +0x48; FireArms::mags 0x0828ca40 returns
     * this + 0x17c (a vector<int>) after following +0x2a0 while the
     * template's +0x340 is not -1 (FA-8); getTotalAmmo 0x0828cb60 tests the
     * template's numOfMag +0x234 for -1 (FA-12). */
    .sol_items_off = 0x3acu,
    .sol_weapons_off = 0x110u,
    .fa_mags_off = 0x17cu,
    .fa_link_off = 0x2a0u,
    .fat_link_off = 0x340u,
    .fat_mags_off = 0x234u,
    /* A soldier's jet pack (core.c kit_heat): BFSoldier::
     * getDamageDampingFromActiveKitParts 0x0827ec00 walks the ActiveKitPart
     * list from [soldier+0x11c] (node+8 the part); ActiveKitPart::update
     * 0x082628e0 tests the state at +0x108 against 4 and works the heat at
     * +0x110 (the cooling off it at 0x082629d0); the template's active and
     * passive heat are +0x194/+0x198 (ledger SWB-1). */
    .sol_kitparts_off = 0x11cu,
    .akp_state_off = 0x108u,
    .akp_heat_off = 0x110u,
    .akpt_heat_off = 0x194u,

    .walk_clamp_count = 1,              /* a torn count cannot make the walk long */
    .sample_reset_next = 0,

    .safe_read = lnxded_safe_read,
    .patch_write = lnxded_patch_write,
    .now_s = lnxded_now_s,
    .net_id_of = lnxded_net_id_of,
    .read_string = lnxded_read_string,
    .read_template_name = lnxded_read_template_name,
    .tree_successor = lnxded_tree_successor,
    .make_replays_dir = lnxded_make_replays_dir,
    .rec_lock = lnxded_lock,
    .rec_unlock = lnxded_unlock,
    .rec_sleep = lnxded_sleep,
    .install_detours = lnxded_install_detours,
    .start_sampler_thread = lnxded_start_sampler_thread,
};

/* --- entry --------------------------------------------------------------- */

/* Runs as the preloaded .so is mapped, before the server's main: no game
 * thread exists yet, so the patches race nothing. */
__attribute__((constructor))
static void recorder_init(void)
{
    recorder_core_init(&lnxded_target);
}

/* A normal exit closes the file with its end record. SIGINT, which lab.py
 * stop sends, ends the server without running exit handlers. */
__attribute__((destructor))
static void recorder_fini(void)
{
    recorder_core_shutdown();
}
