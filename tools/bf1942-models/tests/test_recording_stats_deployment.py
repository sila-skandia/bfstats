"""The actual CI API Deployment must wire the dedicated recording-stats PVC."""
# watches: deploy/app/deployment.yaml deploy/recording-stats/api-volume.patch.yaml
import json
from pathlib import Path
import subprocess
import unittest

ROOT = Path(__file__).resolve().parents[3]


def load_documents(relative):
    # js-yaml is supplied by the existing UI toolchain installed by bootstrap.
    script = "const fs=require('fs');const yaml=require(require.resolve('js-yaml',{paths:[process.cwd()+'/ui']}));console.log(JSON.stringify(yaml.loadAll(fs.readFileSync(process.argv[1],'utf8')).filter(Boolean)));"
    output = subprocess.run(['node', '-e', script, str(ROOT / relative)], cwd=ROOT,
                            check=True, capture_output=True, text=True)
    return json.loads(output.stdout)


def named(items, name):
    matches = [item for item in items if item['name'] == name]
    if len(matches) != 1:
        raise AssertionError(f'Expected exactly one {name} entry; found {len(matches)}')
    return matches[0]


class RecordingStatsDeploymentTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.documents = load_documents('deploy/app/deployment.yaml')
        cls.deployment = next(item for item in cls.documents
                              if item['kind'] == 'Deployment' and item['metadata']['name'] == 'bf42-stats')
        cls.spec = cls.deployment['spec']['template']['spec']

    def test_normal_api_deployment_enables_side_store_on_its_own_pvc(self):
        api = named(self.spec['containers'], 'nginx')
        self.assertEqual(named(api['env'], 'RecordingStats__Path')['value'],
                         '/mnt/recording-stats/observations.db')
        self.assertEqual(named(api['volumeMounts'], 'recording-stats')['mountPath'], '/mnt/recording-stats')
        self.assertEqual(named(self.spec['volumes'], 'recording-stats')['persistentVolumeClaim']['claimName'],
                         'bfstats-recording-stats')

    def test_existing_primary_target_and_single_writer_strategy_are_preserved(self):
        api = named(self.spec['containers'], 'nginx')
        self.assertEqual(named(api['env'], 'DB_PATH')['value'], '/mnt/data/playertracker.db')
        self.assertEqual(named(api['volumeMounts'], 'stats-data')['mountPath'], '/mnt/data')
        self.assertEqual(named(self.spec['volumes'], 'stats-data')['persistentVolumeClaim']['claimName'],
                         'bf42-stats-pvc-v2')
        self.assertEqual(self.deployment['spec']['replicas'], 1)
        self.assertEqual(self.deployment['spec']['strategy']['type'], 'Recreate')

    def test_permission_init_only_touches_new_mount_and_remains_bounded(self):
        owner = named(self.spec['initContainers'], 'recording-stats-owner')
        self.assertEqual(owner['command'], ['sh', '-ec',
                         'chown 1000:1000 /mnt/recording-stats && chmod 0750 /mnt/recording-stats'])
        self.assertEqual(owner['volumeMounts'], [{'name': 'recording-stats', 'mountPath': '/mnt/recording-stats'}])
        self.assertEqual(owner['securityContext'], {'runAsUser': 0, 'runAsGroup': 0})
        self.assertEqual(owner['resources']['limits'], {'cpu': '50m', 'memory': '32Mi'})

    def test_uid_1000_sqlite_tools_has_the_side_store_for_read_only_verification(self):
        tools = named(self.spec['containers'], 'sqlite-tools')
        self.assertEqual(tools['securityContext']['runAsUser'], 1000)
        self.assertEqual(named(tools['volumeMounts'], 'recording-stats')['mountPath'], '/mnt/recording-stats')


if __name__ == '__main__':
    unittest.main()
