import importlib.util,unittest,tempfile,pathlib,sqlite3,json,time
from unittest.mock import patch
spec=importlib.util.spec_from_file_location('watch',str(pathlib.Path(__file__).with_name('shop-watch.py')));watch=importlib.util.module_from_spec(spec);spec.loader.exec_module(watch)
class Tests(unittest.TestCase):
 def test_dedup_recovery_and_unsent_alert(self):
  new,notes=watch.decide({}, {'issues':{'page':'down'}},100);self.assertEqual(len(notes),1)
  new,notes=watch.decide({'incidents':new},{'issues':{'page':'down'}},101);self.assertEqual(len(notes),1)
  new['page']['lastSent']=101
  _,notes=watch.decide({'incidents':new},{'issues':{'page':'down'}},200);self.assertEqual(notes,[])
  _,notes=watch.decide({'incidents':new},{'issues':{'page':'down'}},2000);self.assertEqual(len(notes),1)
  _,notes=watch.decide({'incidents':new},{'issues':{}},201);self.assertEqual(notes[0][0],'recovery:page')
 def test_public_outage_is_confirmed_and_missing_database_never_reads_as_zero(self):
  with patch.object(watch,'DB','/does-not-exist/store.db'),patch.object(watch,'get',return_value={'ok':False,'ms':1}) as get:
   metrics,recipient=watch.collect(time.time());self.assertEqual(get.call_count,6);self.assertIn('database',metrics['issues']);self.assertIsNone(recipient);self.assertEqual(metrics['visits'],{})
 def test_monitor_send_failure_does_not_mark_alert_delivered(self):
  with tempfile.TemporaryDirectory() as d,patch.object(watch,'STATE',pathlib.Path(d)/'state.json'),patch.object(watch,'collect',return_value=({'issues':{'page':'down'},'visits':{}},'123')),patch.object(watch,'send',return_value=False):
   watch.main();state=json.loads(watch.STATE.read_text());self.assertEqual(state['incidents']['page']['lastSent'],0);self.assertIsNone(state['lastDeliveryAt'])
 def test_without_bound_manager_no_message_is_sent(self):
  with tempfile.TemporaryDirectory() as d,patch.object(watch,'STATE',pathlib.Path(d)/'state.json'),patch.object(watch,'collect',return_value=({'issues':{'page':'down'},'visits':{}},None)),patch.object(watch,'send') as send:
   watch.main();send.assert_not_called()
if __name__=='__main__':unittest.main()
