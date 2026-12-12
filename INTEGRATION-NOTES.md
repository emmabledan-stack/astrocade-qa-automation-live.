# Astrocade QA scheduler-hold integration bundle

These are the eight top-level Google AI Studio project files reviewed for the scheduler/operator-hold update. The bundle intentionally excludes the stale nested ZIP, temporary .aistudio artifacts, lockfiles, and unrelated files.

Target: a NEW integration branch created from main (main currently at 6b6f736999eac59d81f611f85b91a93e48517b9e). Do not upload directly to main.

The daily-astrocade-qa GitHub Actions workflow must remain disabled manually. The YAML also has its cron schedule commented out and worker environment flags set false. Do not enable or dispatch it as part of this integration.

The worker and test files include the previously merged WORKER_MAX_MINUTES_PER_RUN checkpoint behavior. Preserve it.

No QA worker was started, no scheduler was activated, no Neon data was changed, and no games were published.
