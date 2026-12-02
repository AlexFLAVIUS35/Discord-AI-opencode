# Local Voice Message Speech-to-Text

## Overview

Discord voice messages are transcribed inside the Modelence bot container using
whisper.cpp. No OpenAI API key, OpenCode API, external speech-to-text service,
or per-minute transcription charge is required.

## Runtime

- Engine: whisper.cpp v1.9.6, CPU inference
- Model: multilingual Whisper tiny (approximately 75 MiB on disk)
- Audio: Discord OGG/Opus voice attachments
- OGG decoding: FFmpeg support compiled into whisper-cli
- Language: automatic language detection
- Maximum attachment size: 25 MiB
- Inference timeout: 180 seconds
- Concurrency: one transcription process at a time across all bot clients
- Temporary audio files are deleted after each transcription

The Docker image builds whisper.cpp, downloads the multilingual model, verifies
the model checksum, and installs both in the production image. Modelence
redeployment therefore installs the local transcription runtime automatically.

## Message flow

1. Detect a Discord voice-message attachment.
2. Queue its attachment metadata if the conversation is already busy.
3. Download the attachment from the Discord CDN.
4. Save it temporarily and pass it to local whisper.cpp.
5. Forward the resulting text through the existing OpenCode prompt flow.
6. Delete the temporary audio file.

## Resource considerations

The tiny model uses approximately 273 MB of RAM while running inference.
Transcription is serialized so multiple Discord bot clients do not each load a
separate model at the same time. CPU performance depends on the shared
resources available to the Modelence service.

## Configuration

- WHISPER_CPP_PATH: defaults to /usr/local/bin/whisper-cli
- WHISPER_MODEL_PATH: defaults to /opt/whisper/models/ggml-tiny.bin
- WHISPER_THREADS: defaults to 2 and is capped at 4

The /voice status command reports whether the local executable and model are
installed. The legacy OpenAI key removal command only removes an unused
old key; it does not disable local Whisper.
