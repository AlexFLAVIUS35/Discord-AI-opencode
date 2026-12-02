# Discord AI + OpenCode

A Discord-first AI assistant powered by [OpenCode](https://opencode.ai/). Chat with your configured OpenCode models from Discord, continue conversations in threads, switch models, use voice messages, and optionally enable access to a configured workspace.

This repository is a customized fork of [remote-opencode](https://github.com/RoundTable02/remote-opencode). The current deployment is designed to run as a container (including on [Modelence](https://modelence.com/)) and can connect multiple Discord bot accounts from one process.

## Highlights

- **Discord conversations:** Start a conversation with `/prompt`; the bot creates a thread and streams the model response back into Discord.
- **Natural follow-ups:** Continue the conversation by sending messages in its thread.
- **Multiple bot accounts:** Run several Discord bot clients from one deployment using numbered token variables.
- **OpenCode V2 integration:** Uses the OpenCode server API and resolves model IDs against the exact server handling each conversation.
- **Model selection:** Browse the live model catalog, filter by text/image support, refresh it, and select an exact provider/model ID.
- **Local voice transcription:** Discord voice attachments are transcribed inside the container with CPU-based `whisper.cpp`. No OpenAI transcription API key is required.
- **Persistent state:** Uses MongoDB when `MONGODB_URI` or `MONGO_URL` is configured; otherwise it falls back to local JSON files.
- **Storage safety:** OpenCode file and tool access is disabled by default. Explicitly activate a configured workspace when you want the assistant to work with files.
- **Personalities and memory:** Configure personal or server-wide assistant behavior and retain conversation context through the persistence layer.
- **Access control:** Optionally restrict use to an allowlist of Discord user IDs.

## Architecture

```mermaid
flowchart TD
    U[Discord users] <--> D[Discord API]
    D <--> B[Discord AI bot process]
    B <--> O[OpenCode CLI / server]
    O <--> M[Configured AI model providers]
    B <--> W[Local whisper.cpp]
    B <--> P[(MongoDB)]
    B --> F[Configured workspace]
```

The bot process connects to Discord and starts OpenCode server instances as conversations need them. Voice attachments are downloaded from Discord's CDN and transcribed locally in the container. Application state is stored in MongoDB when configured, with a local-file backend available for development.

## Deployment

### Modelence

The repository includes a Dockerfile that builds the bot and its local Whisper runtime. To deploy from the project directory using the Modelence CLI:

```bash
npx modelence@latest deploy
```

Configure the required environment variables in the Modelence project before deploying.

### Required environment variables

| Variable | Purpose |
| --- | --- |
| `BOT_1TOKEN` | Discord bot token. Use numbered variables for each bot account. |
| `MONGODB_URI` or `MONGO_URL` | MongoDB connection string for persistent application state. |

At least one Discord bot token is required. Add more accounts with `BOT_2TOKEN`, `BOT_3TOKEN`, and so on. The numbers do not have to be consecutive. If no numbered token variables are present, `DISCORD_TOKEN` is accepted as a single-bot fallback.

### Optional environment variables

| Variable | Purpose |
| --- | --- |
| `OPENCODE_STORAGE_PATH` | Absolute path to the workspace that can be enabled with `/storage activate`. |
| `GOOGLE_GENERATIVE_AI_API_KEY` | Enables the configured Google default model when available. |
| `OPENCODE_SERVER_PASSWORD` | Password for OpenCode server HTTP Basic authentication. |
| `OPENCODE_SERVER_USERNAME` | OpenCode server username; defaults to `opencode` when password authentication is enabled. |
| `HTTP_PROXY`, `HTTPS_PROXY`, `ALL_PROXY` | Optional outbound proxy configuration. |
| `NO_PROXY` | Hosts that should bypass the proxy. Loopback traffic is kept direct. |

Configure any additional provider credentials required by the models you intend to use. Never commit Discord tokens, database connection strings, or provider credentials to Git.

## Voice transcription

Voice messages use a local `whisper.cpp` runtime built into the Docker image:

- Engine: `whisper.cpp` v1.9.6, CPU inference.
- Model: multilingual Whisper tiny.
- Language: automatic detection.
- Maximum attachment size: 25 MiB.
- Inference timeout: 180 seconds.
- One transcription process runs at a time to limit memory use across bot clients.
- Temporary audio files are deleted after transcription.

The image downloads the model during its build and verifies its checksum. No OpenAI API key or external speech-to-text service is needed.

Use `/voice status` in Discord to check whether the binary and model are available in the running deployment. `/voice remove` only removes a legacy OpenAI key; it does not disable local Whisper.

See [docs/voice-stt-spec.md](docs/voice-stt-spec.md) for implementation details and resource considerations.

## Getting started

### Prerequisites

- Node.js 22 or later.
- An OpenCode-compatible environment and provider credentials for the models you want to use.
- One or more Discord applications/bot accounts.
- MongoDB for persistent state across container restarts (recommended for hosted deployment).

### Run locally

```bash
git clone https://github.com/AlexFLAVIUS35/Discord-AI-opencode.git
cd Discord-AI-opencode
npm install
npm run build
```

Set at least one bot token and any provider/database/workspace variables in your environment, then start the bot:

```bash
npm start
```

For development:

```bash
npm run dev start
```

Run the test suite:

```bash
npm test
```

Build TypeScript:

```bash
npm run build
```

## Discord commands

| Command | Description |
| --- | --- |
| `/prompt prompt:<message>` | Start a new AI conversation in a thread. |
| `/model list` | List models reported by OpenCode. |
| `/model media` | List models that support image input. |
| `/model text` | List models that support text input. |
| `/model refresh` | Refresh the model catalog from OpenCode. |
| `/model set name:<provider/model>` | Select an exact model ID for the current channel. |
| `/voice status` | Check local Whisper availability. |
| `/voice remove` | Remove a legacy OpenAI transcription key. |
| `/storage status` | Show whether workspace access is enabled for this conversation. |
| `/storage activate` | Enable access to the configured workspace. |
| `/storage deactivate` | Disable workspace access and reset the conversation session. |
| `/activate` | Enable normal-message AI replies in this channel or thread. |
| `/deactivate` | Disable normal-message AI replies in this channel or thread. |
| `/session list` | Browse sessions for the current project/workspace. |
| `/session attach` | Attach an existing session to the current thread. |
| `/session detach` | Detach the current thread from its session. |
| `/session info` | Show information about the attached session. |
| `/allow add user:<user>` | Add a Discord user to the allowlist. |
| `/allow remove user:<user>` | Remove a user from the allowlist. |
| `/allow list` | Show the allowlist. |
| `/personality set` | Set your personal assistant personality. |
| `/personality view` | View the active saved personality. |
| `/personality reset` | Remove your personal personality. |
| `/personality all set` | Set a server-wide personality (administrator only). |
| `/personality all on` / `off` | Enable or disable the server-wide personality. |
| `/personality all reset` | Remove the server-wide personality. |
| `/interrupt` | Interrupt the active generation in the current conversation. |
| `/reset` | Reset the current conversation/session. |

Command availability can depend on whether the bot is installed in a server or as a Discord user-installed app, and on the user's permissions.

## Recommended first-use workflow

1. Invite the bot to your Discord server or add it as a user-installed app where supported.
2. Start a conversation with `/prompt`.
3. Continue by sending normal messages in the created thread.
4. Use `/model list` and `/model set` to choose a model.
5. Check `/voice status`, then send a Discord voice message in a supported conversation.
6. Keep storage disabled for chat-only use. To let OpenCode access files, configure `OPENCODE_STORAGE_PATH` and run `/storage activate` in the conversation. Use `/storage deactivate` when finished.

## Storage and safety model

Storage access is **disabled by default**. In chat-only mode, OpenCode runs with restrictive runtime permissions that block workspace/file and tool access. This is intended for conversations that should not operate on a codebase.

To enable file access:

1. Set `OPENCODE_STORAGE_PATH` to the absolute path of the intended workspace.
2. Run `/storage activate` in the relevant channel or thread.
3. The current session is reset so the new permission mode applies to a fresh OpenCode session.

Run `/storage deactivate` to stop the storage-enabled server and return to chat-only mode. Only enable workspace access in conversations and servers you trust.

The optional allowlist can further restrict who may interact with the bot. An empty allowlist means access restrictions are disabled. Configure the initial allowlist through the supported setup/configuration path before exposing the bot to untrusted users. The Discord `/allow` command cannot bootstrap an empty allowlist, and it will not remove the last authorized user.

## Persistence

The persistence layer selects its backend at startup:

- **MongoDB:** Set `MONGODB_URI` or `MONGO_URL`. State is loaded from the database and writes are flushed during graceful shutdown.
- **Local files:** If neither MongoDB variable is set, state is stored under `~/.remote-opencode/` for local development.

Secrets such as Discord bot tokens and provider credentials should be supplied through environment variables, not stored in MongoDB application state.

## OpenCode server authentication

If the OpenCode server uses HTTP Basic authentication, set `OPENCODE_SERVER_PASSWORD` in the bot process. The optional `OPENCODE_SERVER_USERNAME` defaults to `opencode`. The bot applies these credentials to its internal OpenCode HTTP requests, including model discovery, session requests, and event streaming.

## Troubleshooting

### No Discord bot connects

- Confirm at least one `BOT_<number>TOKEN` variable is configured, or use `DISCORD_TOKEN` for one bot.
- Check that each token belongs to a valid Discord bot application.
- Review the container logs for Discord login errors.

### No models appear

- Confirm OpenCode starts successfully and provider credentials are configured.
- Run `/model refresh` after the OpenCode server is available.
- Check the deployment logs for provider initialization or authentication errors.

### A selected model is reported as unavailable

The bot validates the selected model against the catalog returned by the exact OpenCode server handling that conversation. Run `/model refresh` and select a model that appears in the refreshed list. If the provider is still initializing, retry after it has loaded.

### Voice transcription is unavailable

- Run `/voice status`.
- If the executable or model is missing, rebuild and redeploy the latest Docker image.
- Check the deployment logs for Whisper build/runtime errors.
- Keep in mind that transcription uses CPU and is serialized to limit memory consumption.

### Workspace access does not work

- Confirm `OPENCODE_STORAGE_PATH` is set to an absolute path in the container.
- Confirm the container user can write to the directory.
- Run `/storage activate` again and check `/storage status`.

### State does not persist after restart

- Confirm `MONGODB_URI` or `MONGO_URL` is set correctly.
- Check that the database network access rules allow the Modelence deployment to connect.
- Inspect logs for persistence initialization or write errors.

## Project structure

```text
src/
├── commands/       # Discord slash commands
├── handlers/       # Discord interaction and message handlers
├── services/
│   ├── persistence/  # MongoDB and local-file state backends
│   ├── voiceService.ts
│   ├── executionService.ts
│   ├── sessionManager.ts
│   ├── serveManager.ts
│   ├── storageService.ts
│   └── ...
├── setup/          # Discord command registration
└── utils/          # Shared helpers

docs/
└── voice-stt-spec.md
Dockerfile          # Multi-stage image build, OpenCode CLI, and local Whisper
```

## Changelog

See [CHANGELOG.md](CHANGELOG.md) for the full project history.

Recent implementation updates include:

- OpenCode V2 model discovery and prompt/session API integration.
- Exact-instance model validation with bounded retries to avoid transient false "model unavailable" errors.
- Local multilingual Whisper transcription inside the container.
- Serialized transcription and temporary audio cleanup.
- Bounded online research behavior to avoid repeated or unbounded web searches.
- MongoDB-backed persistence for hosted deployments.

## License

MIT. See [LICENSE](LICENSE).
