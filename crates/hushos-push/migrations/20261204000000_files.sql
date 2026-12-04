-- Tokens for the HushOS folder in a Mac's Finder (PushKit's, not a notification's). The check is
-- replaced rather than dropped: a platform the relay can't send to must never be stored.
alter table registrations drop constraint registrations_platform_check;
alter table registrations add constraint registrations_platform_check
    check (platform in ('apns', 'apns-sandbox', 'apns-files', 'apns-files-sandbox', 'fcm'));
