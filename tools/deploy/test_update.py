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

    def image_docker(self, rmi=None, refused=range(1, 13)):
        images = [dict(Id='sha256:%d' % n, Created='2026-01-%02dT00:00:00Z' % n) for n in range(1, 13)]
        refs = ['rouen-fork:' + '%040x' % n for n in range(1, 13)]
        removed = []
        def docker(*args, **_):
            if args[:2] == ('image','ls'):
                return '\n'.join(refs + ['rouen-fork:local']).encode()
            if args[:2] == ('image','inspect'):
                return self.u.json.dumps([images[refs.index(r)] for r in args[2:]])
            if args[0] == 'ps':
                return b'app stopped'
            if args[:2] == ('container','inspect'):
                return self.u.json.dumps([{'Image':'sha256:12'}, {'Image':'sha256:2'}])
            if args[0] == 'rmi':
                self.assertNotIn('-f', args)
                n = int(args[1].split(':')[1], 16)
                if rmi and n in refused:
                    raise rmi
                removed.append(n)
            return b''
        self.u.docker = Mock(side_effect=docker)
        return removed

    def test_prune_keeps_newest_used_and_rollback_images(self):
        removed = self.image_docker()
        (self.u.ROOT/'worker-failed').write_text('sha256:4')
        self.u.prune_images('sha256:12', 'sha256:3')
        self.assertEqual(sorted(removed), [1, 5, 6, 7])

    def test_prune_goes_on_after_docker_refuses_an_image(self):
        for error in (subprocess.CalledProcessError(1, 'docker'), subprocess.TimeoutExpired('docker', 120)):
            removed = self.image_docker(error, refused=[5])
            self.u.prune_images('sha256:12', 'sha256:3')
            self.assertEqual(sorted(removed), [1, 4, 6, 7])

    def test_prune_errors_never_fail_a_verified_update(self):
        self.image_docker(subprocess.CalledProcessError(1, 'docker'))
        self.u.prune_images()
        self.u.docker = Mock(side_effect=subprocess.TimeoutExpired('docker', 60))
        self.u.prune_images()

    def test_prune_runs_only_after_a_verified_update(self):
        self.u.prune_images = Mock()
        self.u.deploy(self.old, 'image', 'sha')
        self.u.prune_images.assert_called_once_with('image', 'original')

    def test_first_install_starts_worker_once(self):
        u = self.u
        del self.old['env']['ROUEN_PLAYBACK_DIR']
        u.deploy(self.old, 'image', 'sha')
        self.assertEqual([c.args[0] for c in u.create.call_args_list], [u.NAME, u.PLAYER])
        u.docker.assert_has_calls([call('start','worker'), call('start','new')])

    def failed_update(self):
        u = self.u
        u.prune_images = Mock()
        u.inspect.side_effect = [self.old, {'env': dict(ROUEN_IMAGE_MANAGED='1', ROUEN_NATIVE='',
            ROUEN_PLAYBACK_DIR=u.SOCKETS), 'Config': dict(Labels={u.REV:'sha', u.LABEL.split('=')[0]:'false'})}, self.old]
        u.verify.side_effect = [RuntimeError(), None]
        with self.assertRaises(RuntimeError):
            u.deploy(self.old, 'image', 'sha')
        self.assertEqual(u.verify.call_args_list, [call('new'), call('old')])
        u.prune_images.assert_not_called()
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



class WorkerTest(unittest.TestCase):
    def setUp(self):
        loader = importlib.machinery.SourceFileLoader('worker_update', str(Path(__file__).with_name('rouen-update')))
        self.u = u = importlib.util.module_from_spec(importlib.util.spec_from_loader('worker_update',loader))
        loader.exec_module(u)
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        u.ROOT = Path(tmp.name)
        u.JOURNAL = u.ROOT/'pending'
        u.ALLOW_DURING_PLAYBACK = True
        self.app = dict(Id='app', Image='target', Config=dict(Labels={u.REV:'a'*40}))
        self.old = dict(Id='old', Image='original', Name='/'+u.PLAYER,
                        State=dict(Running=True, StartedAt='before'))
        self.new = dict(Id='new', Image='target', RestartCount=0,
                        State=dict(Running=False, StartedAt='after'))
        self.current = self.old
        u.config = Mock(return_value=dict(TZ='UTC', ROUEN_PLAYBACK_DIR=u.SOCKETS, ROUEN_IMAGE_MANAGED='1'))
        u.inspect = Mock(side_effect=lambda name: {u.NAME:self.app, u.PLAYER:self.current, 'old':self.old, 'new':self.new}[name])
        u.player_identity = Mock(side_effect=lambda: (self.current['Id'],self.current['State']['StartedAt']))
        u.docker = Mock(side_effect=self.docker)
        u.ready = Mock(return_value=True)
        u.verify = Mock()
        u.worker_status = Mock(return_value='idle')
        u.create = Mock(side_effect=self.create)
        u.fetch = Mock(side_effect=AssertionError('no release request on a worker tick'))
        u.remove_candidate = Mock()
        self.addCleanup(u.os.umask, u.os.umask(0o077))

    def docker(self, op, *args):
        if op in ('start','stop'):
            self.u.inspect(args[-1])['State']['Running'] = op=='start'
        if op=='rename':
            self.u.inspect(args[0])['Name'] = '/'+args[1]
            if args[1]==self.u.PLAYER:
                self.current = self.old

    def create(self,name,image,env,transaction):
        self.assertEqual((name,image),(self.u.PLAYER,'target'))
        self.new.update(Name='/'+name, Config=dict(Labels={'rouen.transaction':transaction}))
        self.current = self.new
        return 'new'

    def tick(self):
        self.u.main(False,worker=True)

    def test_current_never_probes_or_restarts(self):
        self.old['Image'] = 'target'
        self.tick()
        self.u.worker_status.assert_not_called()
        self.u.docker.assert_not_called()

    def test_during_playback_override_never_applies_to_worker(self):
        for result in ('busy','unavailable'):
            self.u.worker_status.return_value = result
            self.tick()
        self.u.docker.assert_not_called()
        self.assertFalse(self.u.JOURNAL.exists())

    def test_play_started_during_preflight_then_later_idle_tick(self):
        u = self.u
        u.worker_status.side_effect = ['idle','busy','idle','idle','busy']
        self.tick()
        self.assertEqual([c.args[0] for c in u.docker.call_args_list],['run'])
        self.tick()
        self.assertEqual([c.args[0] for c in u.docker.call_args_list],['run','run','stop','rename','start','rm'])
        u.docker.assert_any_call('stop','-t','5','old')
        u.verify.assert_called_once_with('app')
        self.assertFalse(u.JOURNAL.exists())
        self.assertTrue(self.new['State']['Running'])
        self.tick()
        u.create.assert_called_once()

    def test_verification_failure_restores_worker_only_and_backs_off(self):
        u = self.u
        u.verify.side_effect = [RuntimeError(),None]
        with self.assertRaises(RuntimeError):
            self.tick()
        self.assertTrue(self.old['State']['Running'])
        self.assertEqual(self.old['Name'],'/'+u.PLAYER)
        u.remove_candidate.assert_called_once_with(u.PLAYER,self.new['Config']['Labels']['rouen.transaction'])
        self.assertFalse(u.JOURNAL.exists())
        self.tick()
        u.create.assert_called_once()

    def test_crash_after_start_verifies_running_candidate_without_a_restart(self):
        u = self.u
        self.old.update(Name='/previous')
        self.old['State']['Running'] = False
        self.create(u.PLAYER,'target',{},'worker-1')
        self.new['State']['Running'] = True
        u.record(dict(kind='worker',app='app',id='old',backup='worker-1',image='target',revision='a'*40))
        u.worker_status.return_value = 'busy'
        self.tick()
        u.docker.assert_called_once_with('rm','old')
        self.assertFalse(u.JOURNAL.exists())

    def test_interrupted_stop_recovers_even_when_public_gateway_is_down(self):
        u = self.u
        self.old['State']['Running'] = False
        u.record(dict(kind='worker',app='app',id='old',backup='worker-1',image='target'))
        self.tick()
        u.docker.assert_called_once_with('start','old')
        self.assertFalse(u.JOURNAL.exists())

    def test_worker_timer_leaves_app_journal_to_the_app_updater(self):
        u = self.u
        u.record(dict(id='app',backup='app-backup'))
        self.tick()
        u.docker.assert_not_called()
        self.assertTrue(u.JOURNAL.exists())

    def test_check_mode_cannot_recover_or_install_a_worker(self):
        u = self.u
        u.record(dict(kind='worker',id='old'))
        with self.assertRaises(ValueError):
            u.main(True)
        u.docker.assert_not_called()
        self.assertTrue(u.JOURNAL.exists())


if __name__ == '__main__':
    unittest.main()
