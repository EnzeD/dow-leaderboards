-- On the VPS database pg_cron cannot run jobs: it connects to localhost over
-- TCP, which pg_hba.conf rejects (only the local socket is trusted). The
-- custom ladder is therefore refreshed hourly by the VPS crontab instead; see
-- "Scheduled database jobs" in docs/vps-deployment.md.
do $$
begin
  if exists (select 1 from cron.job where jobname = 'refresh-custom-ladder') then
    perform cron.unschedule('refresh-custom-ladder');
  end if;
end $$;
