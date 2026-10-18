-- Seed a parent + linked subagent pair so the UI can be verified offline.
-- Dev DB only; ids are fixed and the script is idempotent.
DELETE FROM session_events WHERE session_id IN ('ss_demo_parent','ss_demo_child');
DELETE FROM sessions WHERE id IN ('ss_demo_parent','ss_demo_child');

INSERT INTO sessions (id, installation_id, owner_user_id, native_id, name, cwd, active_runtime_id, archived, busy, updated_at)
VALUES ('ss_demo_parent','inst_05e36b010f5f8306e35a0daa',1,'demo-parent',NULL,'/home/volca/git/souk/pi-hub',NULL,0,0,datetime('now')),
       ('ss_demo_child','inst_05e36b010f5f8306e35a0daa',1,'demo-child','Explore#deadbeef','/home/volca/git/souk/pi-hub',NULL,0,1,datetime('now'));
UPDATE sessions SET parent_session_id='ss_demo_parent', agent_id='deadbeef-1234', agent_type='Explore'
 WHERE id='ss_demo_child';

INSERT INTO session_events (session_id, runtime_id, sequence, kind, class, payload, superseded, created_at) VALUES
 ('ss_demo_parent','rt_demo_p',1,'message.end','canonical','{"role":"user","text":"audit the sync path and tell me what can lose events"}',0,datetime('now','-20 minutes')),
 ('ss_demo_parent','rt_demo_p',2,'message.end','canonical','{"role":"assistant","text":"Delegating a read-only audit.","thinking":"fan this out"}',0,datetime('now','-19 minutes')),
 ('ss_demo_parent','rt_demo_p',3,'tool.end','canonical','{"tool_call_id":"tc_a1","name":"Agent","args":"{\"description\":\"audit sync loss paths\",\"subagent_type\":\"Explore\"}","output":"agent finished: 3 loss paths found","agent_id":"deadbeef-1234","is_error":false}',0,datetime('now','-18 minutes')),
 ('ss_demo_parent','rt_demo_p',4,'message.end','canonical','{"role":"assistant","text":"Three paths: outbox overflow, gap-without-snapshot, stale ack."}',0,datetime('now','-17 minutes')),
 ('ss_demo_child','rt_demo_c',1,'message.end','canonical','{"role":"user","text":"audit the sync path: read-only, report loss paths"}',0,datetime('now','-19 minutes')),
 ('ss_demo_child','rt_demo_c',2,'tool.end','canonical','{"tool_call_id":"tc_c1","name":"bash","args":"cat extension/src/outbox.ts","output":"tryEnqueue: over capacity -> resyncRequired","is_error":false}',0,datetime('now','-18 minutes')),
 ('ss_demo_child','rt_demo_c',3,'tool.end','canonical','{"tool_call_id":"tc_c2","name":"read","args":"outbox.ts 140-200","output":"overflow path confirmed","is_error":false}',0,datetime('now','-18 minutes')),
 ('ss_demo_child','rt_demo_c',4,'message.end','canonical','{"role":"assistant","text":"Three loss paths: 1) outbox overflow marks resync but live rows already fanned out; 2) gap detected after snapshot window; 3) ack lost then chain re-push double-applies."}',0,datetime('now','-17 minutes'));
