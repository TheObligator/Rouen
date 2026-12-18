"""Exercise the host update transaction without connecting to Docker or Roon."""
import importlib.machinery, importlib.util
from pathlib import Path
import subprocess
import tempfile
import unittest
from unittest.mock import Mock, call


class UpdateTest(unittest.TestCase):
    def setUp(self):
        script = Path(__file__).with_name('rouen-update')
        loader = importlib.machinery.SourceFileLoader('updater', str(script))
        self.u = u = importlib.util.module_from_spec(importlib.util.spec_from_loader('updater', loader))
        loader.exec_module(u)
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        u.ROOT = Path(tmp.name)
        u.JOURNAL = u.ROOT/'pending'
        u.ALLOW_DURING_PLAYBACK = True
        u.docker = Mock(return_value=b'')
        u.ready = Mock(return_value=True)
        u.verify = Mock()
        u.snapshot = Mock(side_effect=lambda b, old: (b/'data.tar').touch())
        u.create = Mock(side_effect=lambda name, *_: 'worker' if name == u.PLAYER else 'new')
        u.player_identity = Mock(return_value=('worker', 'before'))
        u.config = Mock(side_effect=lambda d: d['env'])
        u.remove_candidate = Mock()
        self.old = dict(Id='old', Image='original', Name='/previous',
                        env=dict(TZ='UTC', ROUEN_PLAYBACK_DIR=u.SOCKETS))
        new = dict(Id='new', RestartCount=0,
                   env=dict(ROUEN_IMAGE_MANAGED='1', ROUEN_NATIVE='', ROUEN_PLAYBACK_DIR=u.SOCKETS),
                   Config=dict(Labels={u.REV:'sha', u.LABEL.split('=')[0]:'false'}))
        u.inspect = Mock(side_effect=[self.old, new, new])

    def test_update_does_not_touch_worker(self):
        u = self.u
        u.deploy(self.old, 'image', 'sha')
        u.create.assert_called_once()
        self.assertEqual(u.create.call_args.args[0], u.NAME)
        self.assertEqual(u.player_identity.call_count, 2)
        self.assertEqual([c for c in u.docker.call_args_list if c.args[0] in ('start','stop','rm')],
                         [call('stop','-t','30','old'), call('start','new'), call('rm','old')])
        self.assertFalse(u.JOURNAL.exists())

    def test_first_install_starts_worker_once(self):
        u = self.u
        del self.old['env']['ROUEN_PLAYBACK_DIR']
        u.deploy(self.old, 'image', 'sha')
        self.assertEqual([c.args[0] for c in u.create.call_args_list], [u.NAME, u.PLAYER])
        u.docker.assert_has_calls([call('start','worker'), call('start','new')])

    def failed_update(self):
        u = self.u
        u.inspect.side_effect = [self.old, {'env': dict(ROUEN_IMAGE_MANAGED='1', ROUEN_NATIVE='',
            ROUEN_PLAYBACK_DIR=u.SOCKETS), 'Config': dict(Labels={u.REV:'sha', u.LABEL.split('=')[0]:'false'})}, self.old]
        u.verify.side_effect = [RuntimeError(), None]
        with self.assertRaises(RuntimeError):
            u.deploy(self.old, 'image', 'sha')
        self.assertEqual(u.verify.call_args_list, [call('new'), call('old')])
        self.assertFalse(u.JOURNAL.exists())
        return [c.args[0] for c in u.remove_candidate.call_args_list]

    def test_rollback_preserves_existing_worker(self):
        self.assertEqual(self.failed_update(), [self.u.NAME])

    def test_failed_first_install_removes_its_worker(self):
        del self.old['env']['ROUEN_PLAYBACK_DIR']
        self.assertEqual(self.failed_update(), [self.u.NAME, self.u.PLAYER])

    def test_restore_leaves_live_files_in_place(self):
        u = self.u
        root = u.ROOT
        for name in u.LIVE:
            (root/name).mkdir()
        (root/'roonstate.json').write_text('original')
        archive = subprocess.check_output(u.backup_command(True).replace('/app/data','.'), cwd=root, shell=True)
        for name in u.LIVE:
            (root/name/'active').write_text('playing')
        (root/'roonstate.json').write_text('bad')
        subprocess.run(u.restore_command(True).replace('/app/data','.'), cwd=root, shell=True, input=archive, check=True)
        self.assertEqual((root/'roonstate.json').read_text(), 'original')
        for name in u.LIVE:
            self.assertEqual((root/name/'active').read_text(), 'playing')


if __name__ == '__main__':
    unittest.main()
