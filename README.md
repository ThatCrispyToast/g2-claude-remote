# Claude Remote

Control [Claude Code](https://code.claude.com/docs) remote-control sessions from
[Even Realities G2](https://www.evenrealities.com) glasses: live output,
permissions, dictation, side questions, and session settings. The companion phone
panel also works in a browser without glasses.

<p align="center">
  <img src="assets/store/02-session-live.png" width="70%" alt="A live session streaming on the 576×288 HUD">
</p>

> Parts of this project are AI-generated. The code has been reviewed and tested;
> use at your own discretion.

## Setup

1. Install from [Even Hub](https://hub.evenrealities.com/landing?package_id=com.thatcrispytoast.clauderemote)
   or sideload `claude-remote-<version>.ehpk`.
2. Run the bridge on a machine logged in to Claude Code, using
   [uv](https://docs.astral.sh/uv/):

   ```bash
   uvx --from "git+https://github.com/ThatCrispyToast/g2-claude-remote#subdirectory=server" claude-remote-bridge
   ```

3. Copy the printed URL and token into the phone panel's **Settings**. Use a URL
   your phone can reach; allow port `8790` through the host firewall if needed.

Keep the bridge on a private LAN or Tailscale network. Anyone with the token can
read and control every remote-control session of the logged-in account.
See [bridge documentation](server/README.md) for options and updates.

Optional dictation uses a [Deepgram key](https://console.deepgram.com) in
Settings. English is the default; choose a
[language code](https://developers.deepgram.com/docs/models-languages-overview)
or `multi` for mixed-language speech. Characters outside Latin-1 may not display
on the glasses, but messages send intact.

For local dictation, start bridge 0.8.0 or later with the `local-stt` extra,
then choose **Bridge** under Dictation in the phone’s Settings screen. Whisper
transcribes the audio on your bridge host. The default model transcribes
English, downloads about 500 MB on first use, and uses roughly 1 GB while
loaded. Wait for **Listening** before speaking. Apple Silicon uses its GPU.
Other hosts use an NVIDIA GPU when CUDA and cuDNN are available, or their CPU.

```bash
uvx --from "claude-remote-bridge[local-stt] @ git+https://github.com/ThatCrispyToast/g2-claude-remote#subdirectory=server" claude-remote-bridge
```

## Controls

- **Scroll** to select or read. In a session, scroll up for history and down for
  live output.
- **Tap** to open or confirm. Tap session output to open Compose for replies,
  context and plan usage, and model, mode, or effort changes.
- **Double-tap** to go back, cancel dictation, or set a prompt aside. Reopen
  deferred prompts from Compose.
- **Long press** on session output to start dictating. Tap to review, long press
  to add more words, then tap the confirmation to send. A message that did not
  get through waits at the top of Compose.
- Open **Settings** in the last row of the session list to set an idle timeout,
  calibrate tilt-to-wake, or show a notification on the blank screen. The
  phone's Settings screen has the same options. Longer session lists have
  **Next page** and **Previous page** controls.
- **Prompts** list Allow and Deny, or a question's options. Details shows the
  whole command or question before you answer. A pick-any question marks each
  option you tap. Submit sends the selection. Type an Other answer on the phone
  or dictate one on the glasses. Deny can include a reason. When the worker
  offers a session-only permission rule, the app shows its scope before approval.

Ask aside answers questions without interrupting the session or adding to its
transcript. Each question uses one model call.

### Sending messages and running commands

On a Claude Code 2.1.328 test worker (2026-11-19), typed and dictated messages
arrived as messages from a peer session. The worker answered ordinary text and
spent a model turn refusing `/context`. Other worker versions may behave
differently. Use **Open in Claude** in the phone panel to send as yourself or
run commands such as `/compact` and `/clear`. To transfer a glasses dictation,
leave it on the confirmation screen and tap **Copy glasses draft** on the phone,
then paste it into Claude. For a typed message, use **Copy draft**. The app's **Context usage** and
**Plan usage** shortcuts show session data directly. [Remote Control](https://code.claude.com/docs/en/remote-control)

Scroll to the top of history on the glasses, or select **Earlier events** on the
panel, to read back to the last conversation reset. Older history, rate-limit
status and session permission rules require bridge 0.7.0. Answer other kinds
of worker dialogs in Claude.

## Development

Requires Node 22.13+ on the 22.x line or Node 24+, and Python 3.10+.

```bash
git clone https://github.com/ThatCrispyToast/g2-claude-remote && cd g2-claude-remote
npm install
cp .env.example .env.local     # set VITE_BRIDGE_URL / VITE_BRIDGE_TOKEN

npm run bridge                 # port 8790; or use the uvx command above
npm run dev                    # port 5175; run in another terminal

npx @evenrealities/evenhub-cli qr --url http://<host>:5175 --external
npm run pack                   # creates claude-remote-<version>.ehpk
```

Use a phone-reachable address for `VITE_BRIDGE_URL`. Settings saved in the panel
override [`.env.local` defaults](.env.example); packaged builds exclude those
defaults and use the panel's Settings instead.

Keep versions in `package.json` and `app.json` in sync. To develop
[`claude-rc-api`](https://github.com/ThatCrispyToast/claude-rc-api) alongside the
app, clone it next to this repo and use `npm run bridge:uv`.

## License

[MITNC-1.0](LICENSE) (MIT + NO CLAUDE). Outside contributions merged
before 2026-12-19 were made under the [MIT License](LICENSE-MIT), and that code
remains available under it.
Not affiliated with Anthropic or Even Realities. The reverse-engineered Remote
Control API may change without notice.
