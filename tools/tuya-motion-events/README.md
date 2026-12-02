# Tuya camera motion events

This optional service consumes camera alarm events from the Tuya Message Service and puts short-lived, sanitized
notifications in a Cloudflare Durable Object queue. A separate events Worker receives and serves this queue. The
Tizen notifier polls that Worker and displays the card without opening a camera stream. Google Home, SmartThings, and
Home CCTV streaming are separate.

## Current setup

- Tuya Message Service is enabled for the Camera project in the India region.
- Production rules deviceEventMessage and devicePropertyMessage are released and enabled for the two linked Realme cameras.
- The default Tuya subscription is consumed by the active OCI service `realme-tuya-camera-events.service`.
- wrangler.events.jsonc binds a SQLite-backed Durable Object. The SmartThings callback namespace is separate.

## Data path

Tuya cameras -> Tuya Message Service (Pulsar) -> this consumer on the always-on OCI VM
-> HTTPS POST to the events Worker -> strongly consistent, short-lived Durable Object queue
-> Tizen notifier polls the events Worker -> overlay card

The consumer uses Tuya's India production topic and the project's default subscription. It filters to the two configured
camera IDs, decrypts the event in memory, drops non-alarm messages, and forwards only event ID, camera ID, event kind,
short text, and timestamp. It does not forward raw Tuya payloads, credentials, or image URLs. Camera images can be added
after confirming the actual alarm payload includes a usable snapshot URL.

For these cameras, one motion can arrive twice: first as `devicePropertyMessage` (protocol 1000), then as a legacy
protocol-4 report about 150–200 ms later. Both contain the same motion DP. The consumer forwards the protocol-1000
report and suppresses a protocol-4 motion for the same camera when it arrives within two seconds of that report. A
later protocol-1000 event is still forwarded, so a new motion can replace the previous alert normally. This filter is
based on observed Tuya deliveries; it is in-memory and resets when the consumer restarts.

## Secrets and runtime settings

Use a root-owned environment file with mode 0600; do not commit or print it:

    TUYA_ACCESS_ID=...
    TUYA_ACCESS_SECRET=...
    TUYA_MQ_ENDPOINT=pulsar+ssl://mqe.tuyain.com:7285/
    TUYA_MQ_ENV=event
    TUYA_MESSAGE_ENCRYPTION=aes_gcm
    CAMERA_NAMES_JSON={"<camera-id>":"Main Door Camera","<camera-id>":"Gate Camera"}
    EVENT_INGEST_URL=https://realme-camera-events.<account-subdomain>.workers.dev/events/ingest
    EVENT_INGEST_TOKEN=...

EVENTS_INGEST_TOKEN and EVENTS_READ_TOKEN are separate Cloudflare Worker secrets. The notifier app receives only the
read token. Tuya keys stay on the event consumer host; they are not placed in the Tizen app or Worker.

## Install on the OCI VM

The service runs independently from the existing audio gateway. It uses Python 3.12, pulsar-client 3.5.0, and
PyCryptodome. Install the service files under /opt/realme-tuya-camera-events, create a tuya-events system user and
virtual environment, then install requirements.txt. Copy the service unit to /etc/systemd/system/, create the private
environment file, and enable it with systemd. Do not enable it until both Cloudflare event secrets are configured and the
Tizen notifier has a read token.

The consumer acknowledges a Tuya message after it is ignored as a non-alarm or accepted by the Worker. If the Worker is
unavailable it negative-acknowledges the message for retry. Logs contain event kind and error classes only.

## Cloudflare event API

- The separate `realme-camera-events` Worker is deployed at
  `https://realme-camera-events.hemanthgamasu000.workers.dev`.
- Deploy future changes to that Worker from `wrangler.events.jsonc` only.
- POST /events/ingest requires EVENTS_INGEST_TOKEN.
- GET /events?after=<unix-ms> and POST /events/ack require EVENTS_READ_TOKEN. The TV acknowledges each event after displaying it, which immediately removes that record from the queue.
- Unacknowledged events expire after five minutes. The Durable Object removes expired records with an alarm even when the TV is offline; polling and new events also prune expired entries. The ingest route rejects alerts older than two minutes.
- Queue reads and writes use a SQLite-backed Durable Object; the events Worker no longer reads or writes Workers KV.
- The BU8000 notifier app 1.2.11 polls every two seconds. It keeps no event cursor/cache on the TV, deletes the previous cursor file during startup, and clears a same-camera card before showing a repeated alert. A failed display is not acknowledged, so it remains eligible for retry. The consumer suppresses the paired protocol-4 mirror before it reaches the TV, preventing that duplicate from immediately replacing the visible card.
- A real motion alert has appeared on the TV. One pre-fix run took 25.71 seconds. After the Durable Object and notifier update, one real alert was accepted 1,193 ms after Tuya's event timestamp (`queue_ms=0`, `display_ms=1,297`); collect more samples before treating that as typical.

The TV polling client is a separate notifier app; it does not alter the Home CCTV stream app or SmartThings integration.
