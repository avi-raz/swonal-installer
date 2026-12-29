# Plan: watch-only sharing

Status: planned, nothing built. Target: a release of its own after 0.3.0.

**Goal:** a helper who is somewhere else can see how an install is going, only while the person at the Tonal wants that.
**Not in this release:** any button for the helper. Watching only. No messages, no stop or retry, no flashing, ever.

## What the person at the Tonal sees

1. **Share progress** in the sidebar. It is off, and nothing is sent until it is pressed.
2. A screen that lists exactly what will be shared, with **Start sharing** and **Cancel**.
3. A link and a separate 8-character code to give to the helper.
4. While it is on: a bar on every screen, "Sharing progress. 1 person is watching. Ends at 11:40 PM", with **Stop sharing**.

It ends when they press Stop sharing, when they quit the app, or after 12 hours. It never starts again by itself.

## What is sent

| Sent | Never sent |
| --- | --- |
| App version, current step, stages, percent, speed, time left | The backup, the boot image, or any file |
| The result of each step and its fix list | ADB keys, checksums of the person's files |
| The cleaned-up log of the current step, last 200 lines | Computer name, user name, home folder path, Wi-Fi or Tonal addresses |

Only fields on an allow list are copied into the message. Log lines also have home paths, IP addresses and serial numbers replaced
before they leave the Mac, and the log can be left out with its own tick box.

## How it works

- The app connects **out** to a small relay over HTTPS. The installer still listens on `127.0.0.1` only. No port is opened.
- The app makes a random 256-bit key and encrypts every message with it (AES-256-GCM). The key is in the part of the link after `#`,
  which browsers do not send to servers. **The relay cannot read what it passes on.**
- The relay keeps only the latest encrypted message per session, in memory, and deletes it when sharing ends. No database, no accounts.
- The viewer needs the link and the code. Five wrong codes end the session.
- The channel is one way by design: the relay has no endpoint that sends anything to the app beyond "how many are watching".

## The relay

Node and Express, in its own repository. Two limits: 64 KB per message, one message per second. It runs in its own container with no
access to other services, behind a tunnel, with only the relay's address public. It has a switch that turns it off for everyone.

## Risks

| Risk | Answer |
| --- | --- |
| Someone gets the link | They also need the code; the person sees the number watching and can stop |
| The relay is broken into | It holds encrypted text it has no key for, but it also serves the viewer page, so a changed page could steal keys. The page is one small file with a strict content policy, and a deploy check compares its checksum |
| A private detail slips into the log | Allow list, replacements, a test for each, and the log is optional |
| Sharing slows or breaks a backup | It runs apart from the step, and any failure only shows "Sharing paused" |

## Done when

- With sharing off, a network capture shows no connection to the relay.
- A test feeds in a log full of names, paths, addresses and keys, and none come out.
- The relay's stored message cannot be read without the key.
- The relay is switched off mid-backup and the backup still finishes.
- Someone outside the house follows a real run from a phone, and loses access within seconds of Stop sharing.

## Order of work

1. The message and its privacy filter, with tests. 2. The relay. 3. The viewer page, reusing the 0.3.0 progress card.
4. The consent and sharing screens. 5. A security review, then a real run.

## To decide

1. Where the relay runs and its public address.
2. Whether the log is included by default. Proposed: no, the person ticks it.
