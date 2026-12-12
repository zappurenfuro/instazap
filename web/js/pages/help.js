import { get, h, icon } from '../lib.js';

const DOCS = {
  apps: 'https://developers.facebook.com/apps',
  overview: 'https://developers.facebook.com/docs/instagram-platform/overview',
  create: 'https://developers.facebook.com/documentation/instagram-platform/create-an-instagram-app',
  started: 'https://developers.facebook.com/docs/instagram-platform/instagram-api-with-instagram-login/get-started',
  hooks: 'https://developers.facebook.com/documentation/instagram-platform/webhooks/setup',
};
const link = (href, text) => h('a', { href, target: '_blank', rel: 'noopener noreferrer' }, text);
const code = (t) => h('code', {}, t);
const steps = (items) => h('ol.hsteps', {}, items.map(([title, ...body]) => h('li', {}, h('div.st', {}, h('b', {}, title), ...body.map((b) => (typeof b === 'string' ? h('p', {}, b) : b))))));
const note = (kind, ...kids) => h('div.callout' + (kind ? `.${kind}` : ''), {}, icon(kind === 'warn' ? 'alert' : 'info'), h('div', {}, ...kids));

export default async function help(ctx) {
  const o = await get('/api/overview');
  const sections = [
    ['start', 'Before you start', () => [
      h('p', {}, 'Instazap publishes through Meta’s official Instagram API, so you need a small Meta app that you own. It is free, takes about ten minutes, and does not need App Review for your own account.'),
      h('ul', {}, [
        h('li', {}, [h('b', {}, 'An Instagram professional account.'), ' Business or Creator. In the Instagram app: Settings > Account type and tools > Switch to professional account. A personal account cannot use the API.']),
        h('li', {}, [h('b', {}, 'A Facebook login'), ' to sign in to Meta for Developers. It does not have to be connected to your Instagram account.']),
        h('li', {}, [h('b', {}, 'This PC stays on'), ' at the time a post is scheduled. Instazap runs on your computer; nothing is hosted for you.']),
      ]),
      note('', 'Meta renames menus from time to time. If a label below differs slightly on your screen, look for the closest match, or follow the official guides: ', link(DOCS.create, 'Create an Instagram app'), ' and ', link(DOCS.started, 'Get started'), '.'),
    ]],
    ['meta', 'Create your Meta app', () => [
      steps([
        ['Open Meta for Developers', h('p', {}, 'Go to ', link(DOCS.apps, 'developers.facebook.com/apps'), ' and log in. If it asks you to register as a developer, accept and finish the short form.')],
        ['Create the app', 'Click Create App. Choose the Other use case, then the Business app type. Give it any name (for example “Instazap”), enter your email, and create it.'],
        ['Add Instagram', 'On the app dashboard, find the Instagram product and click Set up. This adds the section called API setup with Instagram login (Meta’s docs use both “Instagram login” and “Instagram business login” for it).'],
        ['Add your Instagram account as a tester', h('p', {}, 'In that section, or under App Roles > Roles, add your Instagram professional account and accept the invitation. If the invitation is not accepted automatically, accept it from the Instagram account you are adding. Meta requires a tester account to be public while you add it.')],
        ['Generate the access token', h('p', {}, 'In API setup with Instagram login, click Generate token next to your account, log in to Instagram, accept the permissions and copy the token. ', h('b', {}, 'Keep it private'), ': it is a password for your account. Tokens made here last about 60 days.')],
        ['Check the permissions', h('p', {}, 'For publishing you need ', code('instagram_business_basic'), ' and ', code('instagram_business_content_publish'), '. Add ', code('instagram_business_manage_insights'), ' for Analytics, and ', code('instagram_business_manage_comments'), ' plus ', code('instagram_business_manage_messages'), ' for Auto-Reply and Auto-DM. Instazap shows both the Instagram-login names and the older Facebook-login names (', code('instagram_content_publish'), ' and so on).')],
      ]),
      note('', h('b', {}, 'Do I need App Review? '), 'Not for your own account. Meta says an app that only serves your own professional account, or accounts you manage, needs Standard Access only, which you have in Development mode. App Review and Business Verification are only for serving other people’s accounts.'),
      note('', h('b', {}, 'Already use a Facebook Page and a system user? '), 'That works too. In Meta Business Suite > Settings > Users > System users, generate a token for your app with ', code('instagram_basic'), ' and ', code('instagram_content_publish'), ' (plus the extras above). It does not expire, which saves renewing every 60 days.'),
    ]],
    ['connect', 'Connect Instazap', () => [
      steps([
        ['Open Settings', 'Paste the token into Access token. Leave API version and API host as they are; the host is detected from the token.'],
        ['Press Test connection', 'Instazap checks the token, finds your Instagram account, reads your publishing quota and lists which permissions are granted. Anything missing is named, so you know exactly what to add in Meta.'],
        ['Press Save configuration', 'The token is encrypted with Windows (DPAPI), only your Windows user can read it, and it is never sent to this page. Your existing posts are then pulled in so History, Analytics and Auto-Reply can use them.'],
        ['Check the sidebar', 'Your @username appears at the top left. Click it to switch accounts or add another.'],
      ]),
      note('warn', 'When the token expires (about 60 days for tokens made in the dashboard), Settings shows the date. Generate a new token the same way and use Replace token. Nothing else is lost.'),
    ]],
    ['publish', 'Publish your first Trial Reel', () => [
      steps([
        ['Start the public tunnel', 'Settings > Public tunnel. Instagram must download the video from a public https link, and Trial Reels cannot use the direct-upload route. The free Cloudflare option needs no account: press Install with winget, then Start. Only that temporary video link is exposed, never the dashboard.'],
        ['Add a video in Publisher', 'Drag in an .mp4 or .mov. Instazap checks it against Instagram’s Reel rules and, if it is not compliant, offers to convert it (using your NVIDIA GPU when available).'],
        ['Write the caption and choose Trial', 'Trial Reels are shown first to people who do not follow you. Pick Manual graduation to decide yourself in the Instagram app, or Automatic to let Meta share it with everyone if it performs. You can choose a cover image; the same cover is used here in the app.'],
        ['Run Verify with Meta', 'This asks Instagram whether it accepts the request and publishes nothing. Do it once before your first real post.'],
        ['Publish or schedule', 'The first real publish asks you to type PUBLISH once. Meta offers no way to confirm a Reel really is a Trial, so Instazap never claims it: open the Trial reels tab in the Instagram app to see it.'],
      ]),
    ]],
    ['schedule', 'Schedule posts', () => [
      h('p', {}, 'Use Schedule in the Publisher, or select several drafts for bulk scheduling (one per day at chosen times). The Planner shows everything on a calendar; drag a post to another day to move it.'),
      note('warn', 'Posts publish only while Instazap is running on this PC. If it was closed at the time, Settings > Schedule decides whether the post goes out late or is marked failed for you to decide.'),
    ]],
    ['checks', 'Checks before publishing', () => [
      h('p', {}, 'Every time you schedule a Reel, and again right before it goes out, Instazap checks your account and token, the publishing quota, the Trial Reel limit, the tunnel, the video, the caption, free disk space, the scheduler and whether the same Reel was already posted. Use Run checks in the Publisher to see them without scheduling.'),
      h('ul', {}, [
        h('li', {}, 'When scheduling, a problem that is only temporary (a full quota, a tunnel that is not open yet) is a warning, not a refusal. A permanent one (an expired token, a video Instagram will not accept) stops the schedule and says what to fix.'),
        h('li', {}, 'When the time comes, a temporary problem is handled for you: the tunnel is started, a failed Instagram request is retried later, and a full quota or Trial Reel limit makes the post wait and try again when a slot opens, for up to 6 hours (36 hours when the time the slot opens is known).'),
        h('li', {}, 'A post that already has an Instagram id, or an identical Reel that went out in the last three days, is never published a second time.'),
      ]),
      note('', 'Meta does not publish the Trial Reel cap. Instazap learns it the first time Meta refuses one, shows it on Overview, and waits for a slot instead of failing from then on.'),
    ]],
    ['experiments', 'A/B experiments', () => [
      h('p', {}, 'An experiment posts two to six versions of a Reel with the same caption, cover and start time (optionally a few minutes apart), as Trial or regular Reels, and compares the numbers Instagram reports for each.'),
      steps([
        ['Create it', 'Experiments > New experiment. Add the videos, one per variation, write the shared caption, pick a cover and a start time. A variation can have its own caption if the caption is what you are testing.'],
        ['Let it run', 'Instazap reads each Reel’s insights 1, 6, 24 and 48 hours after it was published, while the app is open. If it was closed at that moment the reading is marked missed instead of being filled in later, because a later number is not comparable.'],
        ['Read the result', 'The page names the variation that is ahead on the metric you chose and lists the actual numbers behind it, including where another variation was better. A lead under 5%, or under 30 views, is shown as too close to call.'],
      ]),
      note('warn', 'Only numbers Instagram returns are shown. Trial Reel insights are not documented by Meta, so a dash means Instagram returned nothing, not zero. Skip rate and watch time are compared only when both variations have them.'),
    ]],
    ['cli', 'Command line', () => [
      h('p', {}, 'For scripts and AI agents: ', code('launch\\instazap-cli.cmd'), ' lists, edits, reschedules, duplicates, cancels and bulk-edits posts, manages experiments and runs the checks. Add ', code('--json'), ' to any command for one JSON document on stdout; failures print ', code('{"ok":false,"error":{...}}'), ' and exit with code 1. The README lists every command.'),
    ]],
    ['reply', 'Auto-Reply and Auto-DM (optional)', () => [
      h('p', {}, 'Off by default. When you turn it on, Instazap answers comments that contain your keywords, with a public reply, a private message, or both. It uses the account you connected, so there is no token to paste again. You only add your Meta app secret.'),
      steps([
        ['Turn it on in Auto-Reply', 'Paste the App secret from your Meta app (App settings > Basic). Instazap uses it to confirm that webhooks really come from Meta. For an app set up with Instagram login, Meta may show a separate Instagram app secret in the API setup with Instagram login section; if Meta’s webhooks are rejected, try the other one. Add instagram_business_manage_comments (and _messages for DMs) to your token if it was made without them.'],
        ['Get a stable address', 'Meta needs an https address that reaches this PC. Cloudflare quick tunnels change every launch, so for webhooks use your own domain or an ngrok static domain (Settings > Public tunnel).'],
        ['Register the webhook in Meta', h('p', {}, 'In your Meta app, Instagram product > Webhooks > Configure. Paste the Callback URL and Verify token shown in Auto-Reply, save, and subscribe to ', code('comments'), ' (and ', code('messages'), ' for DMs). ', link(DOCS.hooks, 'Meta’s webhook guide'), '.')],
        ['Create a campaign', 'Pick keywords, the reply text and which post it applies to: every post, a post made here, or any post that already exists on your account (they are listed after the first sync).'],
      ]),
      note('warn', 'Meta’s documents say webhooks for other people’s comments require the app to be Live, and do not say whether Trial Reels send comment notifications at all. In practice comments on Trial Reels have arrived, but test with a comment from a second account after any change. If Auto-Reply shows a warning about the callback URL, Meta still has an old address: paste the new one in the Meta dashboard and press the confirm button.'),
    ]],
    ['accounts', 'More than one account', () => [
      h('p', {}, 'Click your @username at the top left and choose Add another account. You get a completely fresh setup, with its own token, drafts, history and campaigns, and nothing is shared with the account you leave. Switch back any time from the same menu.'),
      note('', 'Only the active account publishes on schedule. Keep the account with scheduled posts open, and Instazap will not switch while a Reel is being published.'),
    ]],
    ['update', 'Updating Instazap', () => [
      h('p', {}, 'Your data (tokens, drafts, history, uploaded videos and every account) is stored in one folder that is separate from the program:'),
      h('pre.code', {}, o.dataDir),
      steps([
        ['Close Instazap', 'Run launch\\Stop-Instazap.cmd, or close it from the task manager.'],
        ['Download and unzip the new version', 'Anywhere you like, for example next to the old folder.'],
        ['Start the new one', 'Use its launch\\Instazap.cmd (run launch\\Create-Shortcut.ps1 again to point the desktop shortcut at it). It finds your data automatically and upgrades it in place. Nothing needs to be filled in again.'],
      ]),
      note('', 'Before upgrading the database format, Instazap saves a copy in the data folder’s backups folder. If you ever see a message that the data is from a newer version, install the newer release; an older one never edits it. Data from the first release (the data folder inside the program folder) is copied across on the first start and the old folder is left as it was.'),
    ]],
    ['trouble', 'Troubleshooting', () => [
      h('dl', { style: { display: 'grid', gap: '12px', margin: 0 } }, [
        ['“Access token is invalid or expired”', 'Generate a new token in the Meta dashboard and use Replace token in Settings.'],
        ['A permission is missing', 'Test connection names it. Add it to the token (or generate the token again with it) and test again. Analytics needs insights; Auto-Reply needs comments and messages.'],
        ['“Instagram could not download the video”', 'The tunnel is not running or is blocked. Start it in Settings and try again. Corporate or VPN networks sometimes block Cloudflare tunnels; use your own https address instead.'],
        ['The daily limit message', 'Instagram allows a fixed number of API posts per rolling 24 hours (shown on Overview). Wait for the window to roll over.'],
        ['The page says “needs the launch key”', 'Open Instazap from its shortcut or launch\\Instazap.cmd. The plain address is protected on purpose.'],
        ['Analytics shows a dash or n/a', 'A dash means the numbers have not been fetched yet; n/a means Instagram refused that number for that Reel. Instagram can take up to 48 hours to report. Nothing is estimated.'],
      ].flatMap(([q, a]) => [h('dt', { style: { fontWeight: 500 } }, q), h('dd.t2', { style: { margin: 0 } }, a)])),
    ]],
  ];
  const jump = (id) => document.getElementById(`help-${id}`)?.scrollIntoView({ behavior: 'smooth', block: 'start' });
  ctx.root.replaceChildren(h('div.help', {},
    h('nav.help-toc', { 'aria-label': 'Help topics' }, sections.map(([id, title]) => h('button', { type: 'button', onclick: () => jump(id) }, title))),
    h('div.help-body', {}, sections.map(([id, title, body]) => h('section.help-sec', { id: `help-${id}` }, h('h2', {}, title), ...body())))));
}
