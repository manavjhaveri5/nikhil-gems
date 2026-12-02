-- Raj's morning briefing and Alex's / Soniya's Monday work, on the server (lib/agents.js,
-- /api/listing-manager action agent_run). Until 2 Dec 2026 these were Claude Code
-- scheduled tasks on the Mac, which missed them whenever it slept. Same times as before (IST):
--   raj-briefing   08:00 daily   (02:30 UTC; the 07:45 snapshot is ready, the 09:30 fallback stays)
--   alex-weekly    Mon 08:30     (03:00 UTC; Alex hands off to Soniya, so he goes first)
--   soniya-weekly  Mon 09:00     (03:30 UTC)
-- A job that already ran today skips (app_rows agent-runs-v1).

select cron.schedule('agent-raj-briefing', '30 2 * * *', $$
  select net.http_post(
    url := 'https://project-nine-tan-22.vercel.app/api/listing-manager',
    headers := jsonb_build_object('Content-Type', 'application/json',
      'x-cron-key', (select key from public.cron_keys where name = 'raj')),
    body := jsonb_build_object('action', 'agent_run', 'job', 'raj_briefing'),
    timeout_milliseconds := 300000)
$$);

select cron.schedule('agent-alex-weekly', '0 3 * * 1', $$
  select net.http_post(
    url := 'https://project-nine-tan-22.vercel.app/api/listing-manager',
    headers := jsonb_build_object('Content-Type', 'application/json',
      'x-cron-key', (select key from public.cron_keys where name = 'raj')),
    body := jsonb_build_object('action', 'agent_run', 'job', 'alex_weekly'),
    timeout_milliseconds := 300000)
$$);

select cron.schedule('agent-soniya-weekly', '30 3 * * 1', $$
  select net.http_post(
    url := 'https://project-nine-tan-22.vercel.app/api/listing-manager',
    headers := jsonb_build_object('Content-Type', 'application/json',
      'x-cron-key', (select key from public.cron_keys where name = 'raj')),
    body := jsonb_build_object('action', 'agent_run', 'job', 'soniya_weekly'),
    timeout_milliseconds := 300000)
$$);
