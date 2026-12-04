/**
 * One-time local helper: mints a Gmail OAuth refresh token for ONE account.
 *
 * Run locally (NOT in CI) once per Gmail account you want the tracker to read:
 *
 *   GMAIL_CLIENT_ID=... GMAIL_CLIENT_SECRET=... node scripts/get-refresh-token.mjs
 *
 * Requires a Google Cloud OAuth 2.0 Client ID of type "Desktop app" with the
 * Gmail API enabled, and http://localhost:53682/oauth2callback allowed as a
 * redirect URI (Desktop-app clients allow loopback redirects on any port
 * automatically). See README.md for the full walkthrough.
 *
 * Sign in with the SPECIFIC Gmail account you're minting the token for —
 * if you're signed into multiple Google accounts in your browser, choose
 * the right one at the account picker.
 *
 * Prints a refresh_token — store it as the matching GitHub Actions secret
 * named in config/accounts.json (refreshTokenEnv), e.g. GMAIL_REFRESH_TOKEN_DHIBIN.
 *
 * To store it without ever printing it, pass the repository and secret name;
 * the token goes to the GitHub CLI on stdin (needs `gh auth login` first):
 *
 *   npm run get-refresh-token -- --save owner/repo GMAIL_REFRESH_TOKEN_DHIBIN
 */
import http from "node:http";
import { spawnSync } from "node:child_process";
import { google } from "googleapis";

const PORT = 53682;
const REDIRECT_URI = `http://localhost:${PORT}/oauth2callback`;

// --save owner/repo SECRET_NAME: hand the token to `gh secret set` instead of
// printing it, so it never lands on a screen, a terminal log or a chat.
const saveAt = process.argv.indexOf("--save");
const save = saveAt === -1 ? null : { repo: process.argv[saveAt + 1], name: process.argv[saveAt + 2] };
if (save && (!/^[\w.-]+\/[\w.-]+$/.test(save.repo || "") || !/^[A-Z0-9_]+$/.test(save.name || ""))) {
  console.error("Usage: --save owner/repo SECRET_NAME");
  process.exit(1);
}

const clientId = process.env.GMAIL_CLIENT_ID;
const clientSecret = process.env.GMAIL_CLIENT_SECRET;

if (!clientId || !clientSecret) {
  console.error("Set GMAIL_CLIENT_ID and GMAIL_CLIENT_SECRET in your environment first.");
  process.exit(1);
}

const oauth2Client = new google.auth.OAuth2(clientId, clientSecret, REDIRECT_URI);

const authUrl = oauth2Client.generateAuthUrl({
  access_type: "offline",
  prompt: "consent", // force a refresh_token even if this client was authorized before
  scope: ["https://www.googleapis.com/auth/gmail.readonly"],
});

console.log("\nOpen this URL, sign in with the Gmail account to track, and approve access:\n");
console.log(authUrl + "\n");
console.log(`Waiting for the redirect back to ${REDIRECT_URI} ...\n`);

const server = http.createServer(async (req, res) => {
  if (!req.url.startsWith("/oauth2callback")) {
    res.writeHead(404);
    res.end();
    return;
  }
  const url = new URL(req.url, REDIRECT_URI);
  const code = url.searchParams.get("code");
  const error = url.searchParams.get("error");

  if (error) {
    res.writeHead(200, { "Content-Type": "text/plain" });
    res.end(`Authorization failed: ${error}. You can close this tab.`);
    console.error(`Authorization failed: ${error}`);
    server.close();
    process.exit(1);
  }

  try {
    const { tokens } = await oauth2Client.getToken(code);
    res.writeHead(200, { "Content-Type": "text/plain" });
    res.end("Success — you can close this tab and return to the terminal.");

    if (!tokens.refresh_token) {
      console.error(
        "\nNo refresh_token was returned. This usually means the account already " +
          "granted this app access before without revoking it. Revoke access at " +
          "https://myaccount.google.com/permissions and run this script again."
      );
      process.exit(1);
    }

    if (save) {
      const r = spawnSync("gh", ["secret", "set", save.name, "--repo", save.repo], {
        input: tokens.refresh_token,
        stdio: ["pipe", "inherit", "inherit"],
      });
      if (r.status === 0) {
        console.log(`\nSaved as ${save.name} in ${save.repo}. The token was not printed.`);
      } else {
        console.error(`\nCould not save it with the GitHub CLI${r.error ? ` (${r.error.message})` : ""}.`);
        console.error("Run `gh auth login`, then run this again.");
        process.exitCode = 1;
      }
    } else {
      console.log("\nRefresh token (store this as a GitHub Actions secret):\n");
      console.log(tokens.refresh_token);
      console.log("");
    }
  } catch (err) {
    console.error("Token exchange failed:", err.message);
  } finally {
    server.close();
    process.exit(process.exitCode ?? 0);
  }
});

server.listen(PORT);
