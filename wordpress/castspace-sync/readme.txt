=== CastSpace Sync for WordPress ===
Tags: podcast, sync, synchronisation, castspace, encryption
Requires at least: 5.6
Tested up to: 7.2
Requires PHP: 7.4
Stable tag: 1.0.0
License: GPLv2 or later

Your own WordPress website as the sync server of the podcast app CastSpace - end-to-end encrypted, one synchronisation per user.

== Description ==

CastSpace Sync keeps CastSpace the same on all devices of a user: subscriptions, playback positions, played and saved episodes,
"Up next", playlists and (optionally) the settings.

* Each WordPress user has their own synchronisation; all their devices are synchronised alike.
* End-to-end encrypted: the app encrypts the data with a key derived from the sync password (PBKDF2, AES-256-GCM). The website stores
  data it cannot read, and only a hash of a value derived from the password.
* No access without registration: after address, user name and sync password are entered in the app, it shows a registration code that
  has to be entered on the page "Synchronisation" in WordPress. Every device signs its requests with its own key (Ed25519).
* The page lists the registered devices; a removed device has to be registered again.
* Changing the sync password: every device asks for the new password.
* Settings (administrators): the address of the interface, the interval (to lower the load of the server), the largest data per device,
  and who may synchronise - by role (default: administrators) and/or single users.
* Languages: English, German, Danish, French, Irish, Italian, Dutch, Norwegian, Portuguese, Swedish, Spanish.

== Installation ==

1. Plugins → Add New → Upload Plugin, choose castspace-sync.zip (from the CastSpace release), activate.
2. Settings → Synchronisation: set the sync password (HTTPS is required for the page to derive the keys).
3. In CastSpace: Settings → Sync → WordPress: enter the address shown on the page, the user name and the sync password, then enter the
   registration code the app shows on the page in WordPress.

== Changelog ==

= 1.0.0 =
* First version.
