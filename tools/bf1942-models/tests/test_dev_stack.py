"""Exercise dev.sh in a disposable checkout; never launch real services."""
# watches: scripts/dev.sh .gitignore docker-compose.dev.yml
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import unittest

REPO = Path(__file__).resolve().parents[3]


class DevStackTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix="bfstats-dev-test-", dir=os.environ.get("TMPDIR"))
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name) / "checkout with spaces"
        for name in ("scripts", "api", "ui", "bin"):
            (self.root / name).mkdir(parents=True, exist_ok=True)
        shutil.copy2(REPO / "scripts/dev.sh", self.root / "scripts/dev.sh")
        self.env = dict(os.environ)
        self.env.pop("RecordingStats__Path", None)
        self.env.pop("UID", None)
        self.env.pop("GID", None)
        self.env["PATH"] = str(self.root / "bin") + os.pathsep + self.env["PATH"]
        self.env["TEST_ROOT"] = str(self.root)
        self.stub("docker", '''
import json, os, sys
from pathlib import Path
root = Path(os.environ["TEST_ROOT"])
args = sys.argv[1:]
(root / "compose-identity.json").write_text(json.dumps({
    "uid": os.environ.get("UID"), "gid": os.environ.get("GID")}))
with (root / "docker.jsonl").open("a") as log:
    log.write(json.dumps(args) + "\\n")
if "ps" in args:
    print("redis")
elif "config" in args:
    print("redis\\nseq")
''')
        self.stub("dotnet", '''
import json, os
from pathlib import Path
root = Path(os.environ["TEST_ROOT"])
(root / "api-env.json").write_text(json.dumps({
    "path": os.environ.get("RecordingStats__Path"),
    "cwd": os.getcwd(),
    "directory_exists": Path(os.environ.get("RecordingStats__Path") or ".").parent.is_dir(),
}))
''')
        self.stub("npm", "import time\ntime.sleep(0.2)\n")

    def stub(self, name, body):
        target = self.root / "bin" / name
        target.write_text("#!" + sys.executable + "\n" + body)
        target.chmod(0o755)

    def run_stack(self, **environment):
        result = subprocess.run(
            ["/bin/bash", str(self.root / "scripts/dev.sh")],
            cwd=self.temp.name, env=dict(self.env, **environment),
            capture_output=True, text=True, timeout=15)
        self.assertEqual(result.returncode, 1, result.stdout + result.stderr)
        return json.loads((self.root / "api-env.json").read_text())

    def test_compose_receives_host_identity_by_default(self):
        self.run_stack()
        identity = json.loads((self.root / "compose-identity.json").read_text())
        self.assertEqual(identity, {"uid": str(os.getuid()), "gid": str(os.getgid())})

    def test_compose_preserves_explicit_identity_overrides(self):
        self.run_stack(UID="1234", GID="5678")
        identity = json.loads((self.root / "compose-identity.json").read_text())
        self.assertEqual(identity, {"uid": "1234", "gid": "5678"})

    def test_local_store_and_sqlite_sidecars_are_ignored(self):
        paths = [".local/recording-stats/observations.db" + suffix
                 for suffix in ("", "-wal", "-shm", "-journal")]
        result = subprocess.run(
            ["git", "check-ignore", "--no-index", "--stdin"], cwd=REPO,
            input="\n".join(paths) + "\n", capture_output=True, text=True, check=False)
        self.assertEqual(result.stdout.splitlines(), paths)

    def test_explicit_path_is_passed_unchanged(self):
        path = str(self.root / "private custom store/stats.sqlite")
        self.assertEqual(self.run_stack(RecordingStats__Path=path)["path"], path)
        self.assertFalse((self.root / ".local/recording-stats").exists())

    def test_explicit_empty_path_keeps_ingestion_disabled(self):
        self.assertEqual(self.run_stack(RecordingStats__Path="")["path"], "")
        self.assertFalse((self.root / ".local/recording-stats").exists())

    def test_cleanup_preserves_preexisting_redis_and_stops_only_owned_service(self):
        self.run_stack()
        calls = [json.loads(line) for line in (self.root / "docker.jsonl").read_text().splitlines()]
        commands = [call[3:] for call in calls]
        self.assertIn(["up", "-d"], commands)
        self.assertIn(["rm", "--stop", "--force", "seq"], commands)
        self.assertFalse(any("down" in call or ("rm" in call and "redis" in call) for call in commands))

    def test_default_is_durable_dedicated_local_database(self):
        expected = self.root / ".local/recording-stats/observations.db"
        actual = self.run_stack()
        self.assertEqual(actual["path"], str(expected))
        self.assertEqual(Path(actual["cwd"]).resolve(), (self.root / "api").resolve())
        self.assertTrue(actual["directory_exists"])
        self.assertFalse((self.root / "api/playertracker.db").exists())
        expected.write_text("existing local data")
        self.run_stack()
        self.assertEqual(expected.read_text(), "existing local data")


@unittest.skipUnless(shutil.which("docker"), "Compose configuration check requires Docker CLI")
class ComposeHealthcheckTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        result = subprocess.run(
            ["docker", "compose", "-f", str(REPO / "docker-compose.dev.yml"),
             "--profile", "*", "config", "--format", "json"], cwd=REPO,
            capture_output=True, text=True, check=True)
        cls.services = json.loads(result.stdout)["services"]

    def test_sqlite_browser_is_opt_in_and_reads_only_a_snapshot(self):
        browser = self.services["sqlite-browser"]
        self.assertEqual(browser.get("profiles"), ["sqlite-browser"])
        self.assertEqual(len(browser["volumes"]), 1)
        mount = browser["volumes"][0]
        self.assertEqual(mount["type"], "bind")
        self.assertEqual(Path(mount["source"]), REPO / ".local/sqlite-browser/playertracker.db")
        self.assertEqual(mount["target"], "/data/playertracker.db")
        self.assertTrue(mount.get("read_only"))
        self.assertFalse(mount.get("bind", {}).get("create_host_path", True))
        self.assertEqual(browser["ports"][0]["host_ip"], "127.0.0.1")
        command = browser["command"][-1]
        self.assertIn("sqlite_web /data/playertracker.db", command)
        self.assertIn("--read-only", command)
        self.assertNotIn("/data/playertracker.db-wal", command)

    def test_sqlite_browser_checks_ipv4_listener_with_get(self):
        self.assertEqual(self.services["sqlite-browser"]["healthcheck"]["test"], [
            "CMD", "wget", "-q", "-O", "/dev/null", "http://127.0.0.1:8080"])

    def test_seq_uses_installed_curl_and_existing_health_endpoint(self):
        self.assertEqual(self.services["seq"]["healthcheck"]["test"], [
            "CMD", "curl", "--fail", "--silent", "--show-error", "--output", "/dev/null",
            "http://127.0.0.1:80/health"])


if __name__ == "__main__":
    unittest.main()
