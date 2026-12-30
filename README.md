# Agent Editor

A code editor in which agents from different vendors work on the same tasks.
The plan, the decisions and the design notes are in [PLAN.md](PLAN.md); the
drawn screens are in [design/](design/).

## What is here

| Folder              | What it is                                                                                   |
| ------------------- | -------------------------------------------------------------------------------------------- |
| `crates/core`       | The core: one process that starts agents, keeps sessions and does everything heavy.          |
| `crates/mock-agent` | A practice agent. It speaks the agent protocol, calls no model and spends nothing.           |
| `crates/shell`      | The desktop app: a window (Tauri 2) with the core running inside it. A workspace of its own. |
| `ui`                | The interface: TypeScript and Solid. It talks to the core over one WebSocket.                |
| `design`            | The design mockups the interface is built from.                                              |

## Run it

You need Rust 1.90 or newer and Node 22 or newer.

**No Rust yet?** `cargo --version` fails with "command not found" when there
is none, or `rustup` has it but the current shell has not picked it up yet.
Install it, then open a new terminal window (not just a new tab) so the
shell sees it:

```bash
curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs | sh
```

**No Node yet?** `node --version` fails the same way. Get it from
[nodejs.org](https://nodejs.org) or, if you use a version manager such as
nvm, `nvm install 22`.

```bash
cd ui && npm install && npm run build && cd ..
```

```bash
cargo run -p ae-core -- --ui-dir ui/dist
```

Then open http://127.0.0.1:4477. Pick "Practice agent" to try it without any
account. Claude, Codex and Gemini start through `npx` and spend tokens on your
own accounts.

While working on the interface, run the core without `--ui-dir` and start the
dev server next to it:

```bash
cd ui && npm run dev
```

## The desktop app

`crates/shell` puts the same core and the same interface into an app for macOS,
Windows and Linux. The core runs inside the app's own process, on a free port
of this computer; the window shows what the core serves. Quitting the app stops
every agent and terminal. On a Mac, closing the window does not quit: the
agents go on working, and the Dock icon brings the window back.

Besides Rust and Node (see "Run it" above if you have neither yet), Linux
needs the libraries Tauri lists (WebKitGTK 4.1 and a few more; the `shell`
job in `.github/workflows/ci.yml` installs them).

```bash
cd ui && npm ci && cd ../crates/shell && npm ci
```

```bash
npm run dev      # builds the interface and the practice agent, then opens the app
npm run build    # the bundles for this system, in crates/shell/target/release/bundle
```

`npm run build` makes a `.app` and a `.dmg` on macOS, an installer on Windows,
a `.deb` and an `.AppImage` on Linux. Nothing is signed. If you have Tauri's
own tool installed, `cargo tauri dev` and `cargo tauri build` do the same.

The app keeps its data where `ae-core` keeps it by default, so both see the
same projects and tasks; do not run both on the same data at once. Another
folder: `--data-dir <folder>` or `AE_DATA_DIR`. To show a built interface from
disk instead of the one inside the app: `--ui-dir ../../ui/dist` or `AE_UI_DIR`.

The app is not a member of the main workspace, because Tauri needs system
libraries the core does not. Its own checks run in its folder, after
`node prepare.mjs` has put the interface and the practice agent in place:

```bash
cd crates/shell && node prepare.mjs && cargo fmt -- --check && cargo clippy --all-targets -- -D warnings && cargo test
```

The icon is drawn in `crates/shell/app-icon.svg`; `npx tauri icon app-icon.png`
makes the sizes in `icons/` from its 1024-pixel picture.

## Check it

```bash
cargo fmt --all -- --check && cargo clippy --workspace --all-targets -- -D warnings && cargo test --workspace
```

```bash
cd ui && npm run check
```

`npm run check` runs the type check, ESLint, the Prettier check and the unit tests.
The browser tests need the core and the interface built first; they include a
pass of axe over every screen, so a control without a name or text that does
not stand out from its background fails the build:

```bash
cd ui && npm run e2e
```

Every automated test uses the practice agent, stand-ins for `gh`, `glab` and
`docker`, for the browser that takes screenshots, for the device tools
(`xcrun`, `adb`, `emulator`, `idb`), for `terraform` and `helm` and for the
runners of tests (`pytest` in a project's environment, `vitest`), a local
stand-in for Linear, and a home folder of its own in which the "conversations
of Claude Code" are written by the test, so nothing is spent, no real account
is touched and no real device is started. One file of the core's tests is the
exception (`crates/core/tests/vitals.rs`): it starts the Chrome, Chromium or
Edge of this computer, without a window and with a profile of its own, to
measure a page that the test itself serves; on a computer without one it says
so and measures nothing. The test cases are listed in [docs/TEST-CASES.md](docs/TEST-CASES.md).

A local SonarQube run (needs Docker):

```bash
scripts/sonar-local.sh
```

## Services

- **GitHub and GitLab** are reached through their own tools, `gh` and `glab`.
  Sign in once with `gh auth login` or `glab auth login`; the core never sees a
  token. Which one a project uses is read from the address of its git remote.
- **Bitbucket** has no such tool, so it is connected in the editor, once: on the
  card of a task's pull request, which says so when it is missing, in the first
  run, or beside the sources on the Issues screen. Bitbucket Cloud takes the
  e-mail of your Atlassian account and an API token made under it with five
  scopes, which the form names (app passwords do not work any more); a
  Bitbucket on a company's own server (Data Center) takes an HTTP access token
  by itself. Bitbucket is asked whose token it is first, and one it does not
  take is not kept; the token stays with the core on this computer and is never
  handed to the page. A task then goes the whole way there: its branch is pushed
  and a pull request opened, its checks, comments and approvals are read,
  answered and given from here, and it is merged, by the ways the target branch
  allows. On the cloud the pipeline is shown step by step: a new one can be
  started, one that runs can be stopped, and a step that waits for a person can
  be let go on; Bitbucket has no way to run a single step again from outside. A
  server of your own has no pipelines, so the builds other services report for
  the commit are shown, each with its link. Bitbucket keeps no issues any more:
  a project there takes them from Linear or Jira. One Bitbucket is connected at
  a time.
- **Linear** needs a personal API key, pasted in its card on the Issues screen
  ("Connect" beside Linear among the sources at the left, or in the line over
  the board), and a team key per project.
- **Jira** is connected from its card in the same place. Jira Cloud
  (`acme.atlassian.net`) takes the e-mail of your Atlassian account and an API
  token made under it, the kind without scopes; a Jira on a company's own
  server (Data Center) takes a personal access token by itself. The address of
  any page of your Jira will do. Jira is asked whose token it is first, and one
  it does not take is not kept; the token stays with the core on this computer
  and is never handed to the page. The open issues assigned to you are then
  listed, and a project can take its issues from a project of Jira ("Use a Jira
  project") instead of its code host. Descriptions and comments are read from
  Jira's own markup, with their tables, code and pictures. Starting a task moves
  its issue to a status that says work goes on, and merging the task's request
  to one that says it is done, by the steps the project's workflow offers your
  account: the usual names ("In Progress", "Done") are taken first, and a step
  that gives an issue up ("Won't do", "Duplicate") never is. What Jira refuses,
  such as a field it wants filled in, is said in the task in its words.
- **An issue or a request in full.** On Home and on Issues every card and row
  that has an issue has a button with the tracker's mark and its key ("#12",
  "APP-6226"), and one whose task has a request a button with its name ("PR
  #128", "MR !48"). Each opens it in a panel at the right; pressed again, it
  closes it, and it shows as pressed while its panel is open. Both panels can
  be open at once, beside the list: the issue first, its request after it,
  whichever was opened first. Another issue takes the place of the open one,
  and so does another request; × or Escape closes one and leaves the other.
  When the window is too narrow for both, only the newest stays. On Issues
  the title of an issue opens it at the right as well, "Open task" goes to its
  task (the agent, the code, the changes and the preview), and an issue
  nobody works on has "Start" in its place. Each panel has in its head a link
  that opens it in the browser, and under its title says in a line how it
  stands, with one button for what comes next and the rest under "More". The
  panel of an issue leads to its task, or starts one and says where and with
  which agent; its tabs are what it says and what was written under it,
  oldest first. The panel of a request names what holds it back: "Mark as
  ready" for a draft; for a pipeline that failed or comments that are open,
  "Ask agent to fix", which gives the agent the names of the jobs with the
  end of their logs, or the comments. What is left before the merge is one
  row that unfolds to the pipeline, the review and the conflicts. Its tabs
  are what it says, the comments (the open ones on lines first, each with a
  press that opens its place in the code), what it changes file by file, and
  the pipeline, where each failed job has the end of its log (on GitHub and
  GitLab) and a button that runs it again. "Details" on the card of a request
  in Changes opens the same panel. Jobs of the pipeline that wait for a
  person are counted: manual jobs on GitLab, started together with "Start all
  6"; on GitHub, jobs that wait for the reviewers of an environment, with
  "Approve and deploy" when GitHub says you are one of them, and otherwise
  who may and a link to the run. Either takes a second press, and what came
  of it is said under the buttons, in the host's words when it refused. A picture in a
  description is kept by the tracker for signed-in people only, so the core
  fetches it with your own sign-in (`gh`, `glab`, the key of Linear or Jira) and hands
  it on. It does that only for the tracker's own places for uploads, and only
  when what comes back is a picture. No comment is added from here: "Reply in
  GitHub" opens the page where it is written.
- **Docker** is used by the Run tab when a project has a compose file.
- **Sentry** is connected from its card on the Issues screen ("Connect" beside
  Sentry among the sources, or in the line over the board), which says the steps: a personal token made in Sentry with Read for Project, Issue
  & Event and Organization is pasted there, and the organization is found by it
  (it can be named as well, by its name or by the address of any page of it,
  and so can the address of your own Sentry, if it is not sentry.io). Where the
  editor is registered at Sentry as an application, "Sign in with Sentry" does
  the same with nothing pasted: Sentry opens in the browser with a short code,
  and approving there connects it. Each project is then joined to one of
  Sentry's projects. Its unresolved errors are a list of their own on that
  screen ("Sentry errors"), and "Start" makes a task whose first message is the
  error with its numbers and the stack trace of its newest event. Sentry is
  only read; it resolves an issue itself when a commit that says "Fixes
  SHOP-1A" reaches it, which is what the request of such a task says.
- **SonarQube or SonarCloud** needs its address and a token, given in its
  row on the Health screen ("Connect SonarQube"). Which of its projects a
  project is, is read from `sonar-project.properties` or given there. "Check
  now" then also reads the quality gate, the worst open findings and the
  places to review, and Health shows them in each project's place of that
  row; "Fix" starts a task with the rule, the file and the line of each.
- **Tool servers** (Model Context Protocol) are listed in Settings: a program
  an agent starts, or an address over HTTP or SSE, with the key each needs.
  Every agent that speaks the protocol is named them when its session opens.
  Sentry, Figma, Notion, Linear, Jira and Confluence, Slack, GitHub, Grafana,
  a browser and library documentation are ready to be filled in. The editor
  calls none of them itself.
- **Where a branch is deployed** is asked of the code host: GitHub's
  deployments (Vercel, Netlify and the like make them) and GitLab's
  environments and deployments (review apps). Preview shows them as links at
  its head. Bitbucket's deployments do not say an address, so none is shown.

The first time, an agent can do this for you: **Set up with an agent** at the head of the
home screen starts Claude or Codex with what you say your team uses (for
example "Linear team APP, our own GitLab at gitlab.example.com"). It follows
[docs/AGENT-SETUP.md](docs/AGENT-SETUP.md) through the editor's own tools:
it reads where things stand, adds your repositories as projects and picks each
project's Linear team or Jira project. Signing in to `gh`, `glab`, Bitbucket, Linear and Jira stays with you;
the agent names the exact command or screen. It changes no code.

## The app in Preview: every width and device on one screen

**App** in Preview shows the running app in frames side by side: browser
widths (each a page of the app at that width) and simulators and emulators
(a picture of each one's screen, taken again and again). A bar above them,
**Devices**, names what is on the screen in the order it stands: the widths
that stand together as one group, then each simulator and emulator with a dot
for how it stands (running, starting, off). A chip brings its frame into
view.

- **Add devices** lists the widths (320, 375, 768, 1024, 1200, 1440, 1600 and
  widths of your own), the simulators Xcode has, under the system each runs
  (iOS, watchOS and the others; a watch has no browser, so it shows its own
  screen), the Android emulators of the Device Manager and phones plugged in
  by USB. Ticking one puts it on the screen; one that is off is started then,
  and shut down again when you leave Preview. One that ran already is left
  alone. Several simulators and emulators run at once, each its own session
  in the core; pictures are asked for only of the frames in view, and less
  often the more there are, so a busy computer is not kept busier.
- **Sets** saves what is on the screen under a name, for the project, and
  shows a set again, in place of what is there or added to it.
- **Order** lists the frames as they stand. A frame is moved by its handle
  (dragged, or with the arrow keys once the handle has the keyboard), pinned
  first, or hidden: it keeps its place and its page, and takes no pictures.
  The order is the project's: every task of it shows its frames the same way.
- **Mirror** repeats what you do in one browser frame (the one that leads) in
  the others: a click, what is typed into a field, a box ticked, a choice, a
  form sent, another page of the app. The element is found again by what it
  is (its id, its test id, its label, its role and name), never by where it
  stands, so it works across widths; a frame that cannot find it says so
  ("Phone 320: no such button"). Each frame can stop following and be kept as
  it was, to compare with. A simulator or an emulator takes part too. It
  opens the app through a relay of its own, so the page there carries the same
  script, which talks to the core over a WebSocket (`adb reverse` gives an
  emulator its port): it follows like a frame, and leads like one, also when
  you click right in the Simulator's window. An app of its own on a device is
  mirrored by the ids it gives its elements (`testID`, `accessibilityIdentifier`,
  a Semantics identifier): a tap on its picture here is described by the device
  (`idb ui describe-point` on a simulator, `uiautomator dump` on an emulator),
  and the others find that element and tap it or set its text whole (`idb ui
  wait`, `ui tap`, `ui set-value` matched by `AXUniqueId`; on Android the
  middle of the element and `input text`). A device waits a while for the
  element; when it does not come, it says so, is marked out of step and stops
  following until Follows is ticked again. Pages follow pages and apps follow
  apps. An Apple Watch is left out (no Safari, and idb does not reach it), and
  an app on a simulator needs idb, which the frame says how to install.

Each frame has **⋯** with its buttons: See it big, Screenshot (a picture
into your next message), how it looks (as all, light or dark), Hide and
Remove; a device also has its buttons (Home, Back, typing), Rotate (an
emulator by its console, a simulator through `idb`), Bring the Simulator
forward, what it shows (the running app or an app the task built) and, for
a simulator that folds and with `idb` on this Mac, how far it is open. At the
bottom, **Fit** lays the frames out all on the screen at one scale (so sizes
compare truly: a device is drawn at its own size in points, from Xcode's
profile of it or the density Android reports), in one row to scroll sideways,
or one at a time.

## The kinds of Preview a project has nothing for

Preview always has **App**, **API**, **Database** and **Jobs**. Five more
kinds come and go with what the project has: **Metrics**, **Package**,
**Perf**, **Infra** and **Emails**. A project without a Dockerfile has no
Infra among them, because a kind with nothing to show would only be in the
way. But a kind that is not there cannot say that it exists, so the ones a
project has nothing for stand behind **More**, at the end of the kinds.

Picking one from that menu puts it among the kinds, and in the place of its
content it says what it shows and what the project must have for it to come
by itself, with the names the core looks for: a `Dockerfile` or a compose
file for Infra, a file with "mail" in its path for Emails, a `build` script
for Perf, and so on. Perf and Metrics also take a command of the project's
own; it is named right there, and the kind is there from then on. The
moment the task writes a file that counts, the explanation gives way to the
kind itself, and the menu lists one kind fewer.

## Numbers and tables in Preview

Work on data and on models is judged by numbers, and the numbers lie in
files. For a project that keeps such files, Preview has **Metrics**: what
the files held where the task's branch left its base, and what they hold
now. It is offered when the project has a file of metrics, or when the task
wrote or changed a table.

- **Metrics.** JSON and YAML files whose name or place says they hold
  results (`metrics.json`, `scores.yaml`, anything under `results/`, `eval/`
  or `reports/`), and the files a `dvc.yaml` lists as metrics. Every number
  in one is a metric, named by where it stands (`eval.accuracy`,
  `runs[0].loss`). The files the task touched come first, each with the
  numbers that differ: before, now, and by how much. A number is called
  **better** or **worse** only when its name says which way is good
  (accuracy, F1 and AUC up; loss, error and latency down); a name that does
  not say, like a count of rows, is only said to have changed. Numbers that
  are the same are counted, not listed.
- **Tables.** The CSV, TSV and JSON Lines files the task wrote or changed:
  how many rows and columns each has on both sides, and what each column
  holds. A column of numbers is told by its smallest, its largest and its
  mean; any other by how many different values it has; both by how many
  rows have nothing in it. A column the task added or dropped is marked.
  The first rows of the table, as the task left it, are a press away.

Nothing is run by reading, so a number is as fresh as the run that wrote
it. And most of what a run writes is not kept in git, so a file of that kind
has no base to stand beside. For that, the view has **the command that
writes the numbers**: the one the project names there, or, until it names
one, one found in the project (a script `eval`, `evaluate`, `metrics` or
`score` of its `package.json`, or the command of the stage of its `dvc.yaml`
that lists metrics). **Run on the task** runs it in the folder of the task,
**Run on the base** in a copy of the project as it was where the branch left
its base, the same copy Perf builds in; both in a terminal of the task,
with what they print a press away. Once the command has run on the base,
the numbers of the base are those that run wrote, for every file, and the
files git is told to ignore are read as well. The copy of the base has no
environment of its own: a command that needs one (a virtual environment,
data that is not in git) has to make it, or be told where it is.

Each number that differs stands on a card of its own, the worse ones first:
by how much it changed, from what to what, and the two sides as bars. A
card says the line of the file its key is written on, nested or in a list
("line 4"; the worse one has **Open at line 4**). The line is read from the
file itself, JSON by the core's own reader and YAML by the parser that reads
the numbers; a name the file gives twice, or a number an alias of YAML
repeats, gets no line. A file
of metrics that does not read is not passed over: the view says where its
reader stopped ("Not JSON at line 7, column 18"), with the lines around that
place and a press that opens the file there. A table has a card for its rows
and one for each column that differs; the columns that are gone or now hold
text where they held numbers stand together under **The shape changed**.
What is wrong of all this (a number that got worse, a file that does not
read, a table that changed its shape) is said in one sentence over the view,
and each has **Ask agent to look**.

**Show it to the agent** puts the numbers of a file, or a table with the
columns that differ, before the agent with your next message.

## A service in Preview

Preview shows a page at several widths and an app on simulators and
emulators. A service that answers in data has nothing to show that way, so
Preview has three more things to look at, next to App.

- **API.** The operations of the service, read from its OpenAPI or Swagger
  description: a file of the project (`openapi.yaml`, `docs/openapi.json` and
  the like), or what the running service gives at `/openapi.json` and the other
  paths frameworks serve it under. A request is filled in from the description
  and sent to the task's own service on this computer; the answer is shown
  with its status, the time it took and its size. Headers kept for the project
  (a key, usually) go with every request. **Contract** compares the
  description with the one of the base: the same file where the branch
  started, or a service that runs the base branch, whose address you give
  under Set up. A service that describes itself only in its code needs no
  base running for that: **Describe the base** runs a command of the project
  that prints the description (the one named under Set up; for a FastAPI app
  the one that asks the app for it) in a copy of the project as it was where
  the branch left its base, the copy Perf builds in, and reads what it
  prints. No service is started. Each difference is weighed by what it does
  to a client written against the base: it breaks clients, it is worth a
  look, or it is safe. For a description of OpenAPI each difference also
  says what changed in the field, the base before the task (`query
  month.required: false → true`, `200 · total: number → string`), and in a
  sentence why that matters to such a client. **Compare again** reads both
  descriptions anew, the view says when it last compared them, the
  operations the task left as they were are named under the changes, and
  **Show the contract to the agent** (or, under one operation, **Show these
  changes to the agent**) puts the changes before the agent with the next
  message. Once
  there is something to compare with, the list holds only the operations the
  task added or changed; "All" above it brings the whole API back, with what
  the task touched first.

  A service that gives no such description may speak **GraphQL**. It is then
  asked for its schema with the introspection query, at `/graphql` (or at the
  path given under Set up, in the same field as the place of a description),
  and every field of its query and mutation types is an operation. They all
  go by `POST` to one path, so the list shows them by what they are, `query
  orders` or `mutation placeOrder`. In place of the blanks of a path and a
  body, the request is a **document**, written for you with the field's
  arguments as variables and what it gives picked two levels down, and its
  **variables** as JSON: the ones the field cannot do without start empty,
  the others are left out. A service of GraphQL says "no" with status 200
  and `errors` in the body; such an answer is shown as a failure, in the
  service's own words. Contract compares the two schemas, the task's and the
  one of a service that runs the base branch: a field or an argument that is
  gone, an argument that is now needed, another type, a new value. A change
  of a type is said once, under the type, and the operations that give or
  take it are marked. In a set a request of GraphQL goes by what it asks, and
  a query counts as a reading though it goes by `POST`. A service with
  introspection turned off is said to have it off; a schema kept as a file
  (`schema.graphql`) is not read, and neither are subscriptions.

  And a service that answers neither question may speak **gRPC**. It is then
  asked what it offers by the reflection of gRPC (under its newer name,
  `grpc.reflection.v1`, and then under the older, `v1alpha`), and every
  method of its services is an operation, shown by the name gRPC calls it
  by: `shop.Orders/ListOrders`. The body of a request is the **message** the
  method takes, written as JSON and sent as protobuf: it starts with the
  fields that are always sent standing empty, two messages down, while a
  field that may be left out or is one of several is left for you. The
  headers go as metadata. The answer comes back as JSON the same way, and
  **the status of gRPC** stands where the status of HTTP stands for the
  others: `OK`, or `NOT_FOUND` with what the service said, shown as an answer
  that failed. A method that gives a stream is read for up to 200 messages,
  2 MB or ten seconds, and shown as a list that says where it was left. A
  method that takes a stream is listed and cannot be sent yet, and the tab
  says so. Contract compares what the task's service offers with what a
  service that runs the base branch offers: a method that is gone or new, a
  field that is gone, moved to another number or of another kind, a value of
  an enum. A service with reflection turned off is said to have it off:
  files of `.proto` are not read. A request of gRPC is not kept in a set, so
  it is not compared against the base field by field, and its time is not
  measured in rounds; "Send 10 times" works as for the others.

  A change that makes a service faster has two things to show: that it is
  faster, and that it answers as before. For the first, **Send** can send a
  request 5, 10, 20 or 50 times and say the middle time and how far the times
  lie apart, with the 50th and the 95th percentile the core reckons from
  them. With a base that runs on this computer, **Send to the base too**
  sends the same request to it as many times: the answer then says what the
  base took ("was 31 ms on the base", and how much faster or slower the task
  is), and the two answers are compared field by field the way a set
  compares them; a request that changes data says first that it changes
  the base's data too. A service that says its own time in a
  `Server-Timing` header has it shown under the answer as it said it. For
  both, requests are kept together as a **set** ("Add to a
  set" under a request; the reads of one screen, say), and **Sets** sends a
  set in rounds: to the task's service alone, or, with **Compare with the
  base**, to the service that runs the base branch as well. Each request then
  goes to both one right after the other, who goes first changes with the
  round, and a round before the first is not counted. The table has the time
  of the base, the time of the task and the change, which is called faster or
  slower only when it is a tenth or more; it says so when the times of the
  two overlap. The first answers of the two are compared as JSON, and every
  place where they part is named by its path (`rows[0].sum`: 40 in the base,
  41 in the task). A field that one service gives differently to two calls of
  its own is not held against the task, and fields can be named to be left
  out. Only readings are sent unless you tick the box, and the base is
  compared with only when it runs on this computer. Over the table a run is
  said in short: how many requests the task answered without a failure, the
  slowest by its 95th percentile, how many got faster or slower than the
  base, and how many answers differ and where the first one parts. A field
  that differs is left out of the next comparison with **Leave it out**
  beside it. With traces, the slowest request also says where its time went
  in the last round. "Show it to the agent" hands the table over in words.

  "It is slow" says little; "three quarters of it is the service's own code"
  says where to look, and that an index will not help. A service that runs
  with OpenTelemetry's instrumentation knows this, and the view asks it:
  every request sent from here names a trace, the service posts what it did
  for it to the editor, and under the answer stands **Where the time went**:
  its own code, the database and other services, each with its time and
  share; every query by its text with how many times it was sent; every call
  to another service with what it was answered. Under the numbers, what they
  show by rule: one query sent five times or more for one request, most of
  the time not in the database, ten calls or more to other services, a call
  answered with an error. A service that sent no trace gets one closed line
  that opens on what to start it with. The traces of the last 200 requests
  of a task are kept, in memory. A set compared with the base says the same
  of both services when both send traces: how many queries each made for a
  request, and "27 → 14 queries" where the two differ.

  What was measured once stays true only while somebody looks, so a set can
  be added to **Done when** as a check ("Keep it true" under the set): the
  answers are those of the base; no request makes more queries than in the
  base; no request is more than so many percent slower than the base, in the
  same run. The core runs the check itself, beside the project's lint and
  tests, and what it prints is a line for each request and the verdict. A
  set that is such a check says so above "Keep it true", with its line and
  how its last run went, and **Run the check now** runs it from there.

  A person waits for a screen, not for a request. **Requests**, among the
  tools of the page in Preview, lists every request the page made with
  `fetch` or `XMLHttpRequest` on one line of time, with how many were on
  their way at once, and keeps the requests of one service as a set. Its
  button counts the requests that failed before the list is open. A request
  that failed shows the start of what came back, and has **Ask <agent> to
  fix** (the request, what it was sent with and what came back go to the
  agent) and **Copy as curl** (to where the app really runs, with the
  headers and body the page sent). Such a
  set is sent the way the page sent it, so many requests together, and the
  time of the whole screen stands beside the time of each request. When the
  screen takes as long as all its requests one after another, the service is
  answering them one at a time, and the view says so.

  "Most of it is the service's own code" asks the next question: which code.
  For a Python service started with **Profile Python code** (see Run, below)
  the answer stands under the breakdown as **Which of its own code**: the
  functions of the project the request spent its time in, the heaviest
  first, each with the time the processor worked in it and the time it only
  waited; how long the collector of garbage ran; how busy the processor was.
  Send the request 10 or 20 times with one press and the profile is of all
  the sendings together, with surer shares. **Write a task from this** opens
  a new task on Home whose text is everything that was measured, so the
  agent starts from numbers, not from "it is slow"; nothing starts until you
  start it.
- **Database.** A workbench. On the left every migration of the project, in
  the order its tool runs them (Alembic by the revisions each names, the
  others by their names): the task's own first, with "new", "changed" or
  "removed" and a dot for how they stand, then the latest three and "N more,
  all on main". Under them the tables, with their rows and size for
  PostgreSQL (from its catalogue) and their columns and indexes when opened:
  what the task's migrations change has a dot, what they add says "new". A
  filter is over both. At the foot **Catalogue**, **Trial** and **Snapshot**
  with how each stands. On the right the query, and a tab beside it for each
  migration, trial, catalogue or snapshot that is opened, each closed with
  its cross.

  A migration in its tab is read from its text and said step by step:
  each step with its line in the file (a button that opens the file there),
  what is written there, and marks for what it comes to: takes a lock,
  rewrites the table, cannot be undone, fails on a table with rows, breaks
  code that uses the old name, written by hand, or safe. On PostgreSQL each
  step names the lock PostgreSQL takes for that kind of statement, by its own
  name for it (`CREATE INDEX` takes SHARE: reads go on, nothing can write;
  `CONCURRENTLY` takes SHARE UPDATE EXCLUSIVE and stops nobody; a changed
  type takes ACCESS EXCLUSIVE and writes the table anew; `SET NOT NULL` reads
  every row; a new key reads the table under SHARE ROW EXCLUSIVE), for how
  long (a moment, or while it reads, rewrites or indexes the table, with the
  table's size from the catalogue), and PostgreSQL's own way to the same
  without holding the lock so long. A verdict on top counts the steps in
  four cells (safe, takes a lock, rewrites the table, cannot be undone) and
  says in a sentence what that comes to. How long a lock lasts is not
  guessed. The way back is read too (Alembic's `downgrade`, the part after
  the way-back mark of a file of SQL, the `.down.sql` of golang-migrate and
  Diesel), with its line. **Show it to the agent** puts the review before the
  agent; **Ask agent to make it safe** opens the conversation with the file
  and the review going along with your next message, and its ▾ does the same
  for another agent in a new chat that may change files. Alembic, Django,
  Prisma, Rails, Laravel, Knex, Diesel, Ecto, golang-migrate, Drizzle and
  plain SQL files are known.

  **Try up, down and up again** runs the migrations on the task's own
  database, takes back the ones the task added and runs them again, and
  says in a tab of its own what they did to the tables and whether the way
  back left the tables as they were, with what each command printed. The
  commands run with the task's environment, so they change the database the
  project's own settings point at. The trial is asked for twice, and refused
  on a database other tasks may use and when the task's environment points
  at a database on another computer. The query is run for reading only until
  you allow changes; **Rows** beside an opened table writes and runs the
  query for it. A database is reached as a service of the task's compose
  project (through the client in its own container, so nothing is installed
  and no password is handled), by the address in the task's environment
  (`DATABASE_URL`, with `psql` or `mysql` of this computer), or as a file of
  SQLite. For a database that is not PostgreSQL a step that stops its table
  is still marked, without a mode: an index built the plain way, a column
  whose type changes, a column that may no longer be empty. An index built
  concurrently, or on a table the same migration makes, is not marked.

  For PostgreSQL there is more. **Catalogue**, opened from the foot of the
  left, asks the database's own books:
  how large each table is, a key to another table that no index starts with,
  two indexes over the same thing, an index nobody used. The last is said as
  "not used here", never as "not needed": the counts are those of this
  database on this computer. What would mend a finding goes into the query
  box with a press, for you to look at and run. **Explain**, beside Run,
  asks for the plan of the query in the box and says it in words: all of a
  large table read to find some rows, a large sort, a join that reads a
  table whole for every row. The query is not run; one that came from a
  trace without its values (`?`, `%s`, `:name`) is planned for any values.
  "Run it for real" runs it, in a session that cannot write, and puts what
  came beside what the planner expected. In the API view every query of
  "Where the time went" has **Plan**, which does the same where the query
  stands.

  **Snapshot**, opened from the foot of the left too, keeps data worth
  measuring on: a request measured on an empty
  database says nothing. Give a path outside the project under Set up; "Take
  one from this database" writes what the database holds there (`pg_dump` for
  PostgreSQL, a copy for SQLite), and "Put it back", with two presses,
  replaces everything the task's database holds with it and runs the
  migrations over it. It is never put back into a database other tasks may
  use. A project whose test setup erases data (`drop_all`, `TRUNCATE`,
  `DatabaseCleaner`) is told so beside it.
- **Jobs.** Celery tasks, Dramatiq actors, Django and Laravel commands,
  Sidekiq workers, Active Job classes and package scripts named like jobs,
  found by reading the files, the ones the task touched first. One is started
  with its arguments (JSON for a queue, the rest of a command line for a
  command) and what it prints is shown as it comes. Each kind has a command
  line the project can replace, for workers that live in a container.
  A job of a queue can also be **run here, past the queue**: the job itself
  is called in the terminal (`task.apply()` for Celery, the actor's own
  function for Dramatiq, `Worker.new.perform` for Sidekiq, `perform_now` for
  Active Job), so no worker and no broker are needed and what it prints is
  right there. What the queue would do for it, such as retries and delays,
  does not happen then, and the run says that it went past the queue. That
  line too can be replaced by the project. The last run through the queue
  and the last run here are kept apart, so the two can be compared: the
  console switches between them ("14:05 here ✓", "14:02 queue ✕"), each with
  its own command line, what it printed and how it ended, also after the
  window is loaded again. A job runs once at a time, whichever way.
  The jobs are listed by kind, each with what it takes and how its last run
  went ("Ended well · 48.2 s"), and each has a **Run** of its own: it runs the
  job again the way it ran last, with the same arguments, through the queue or
  past it. A job that takes something it was never given is not run blind: its
  form opens and says what it takes. Under the list, **The queue** says whether
  the worker and the broker (Redis, RabbitMQ and the like) among what the task
  runs are up, and starts the ones that are not, as the Run tab does. The run
  on show is a console: how it ended and how long it took, how many lines said
  WARNING or ERROR (those lines marked), the command line, what it printed,
  when it started and ended, **Copy**; **Open in the editor** goes to where
  the job is written.

An answer, the rows of a query, a trial and a run can each be **shown to the
agent**: the text goes along with your next message, with what you say is
wrong with it. The values of the headers kept for the project and the secrets
of the task's environment are left out.

The Run tab starts such a service too. Beside the scripts of `package.json`
it offers the lines of a `Procfile`, and for a project that names nothing
itself the command of its framework: Django, FastAPI, Flask, Rails, Laravel,
a Go program, and a Celery worker where an app is made. `PORT` among the
task's own values moves the port, so two tasks can run side by side.

**Trace requests**, in the head of the Run tab, is off until you check it,
and is kept for the task. Checked, what the task starts from then on is
given the address the editor takes traces at, and a Python service gets
`opentelemetry-instrument` before its command. With `uv` the packages come
along for that one run and the project's environment and lock file stay as
they are; with Poetry, Pipenv or a `.venv` they must be in the environment
already, and the tab says what to install when they are not. A service in
a container is given the address only: nothing is put before a command
inside a container. Unchecked, everything starts exactly as the project
says.

A container reaches the editor by the name `host.docker.internal`. Docker
Desktop carries what is sent there over to this computer's own address,
where the editor listens. A Docker that runs on the computer itself, as on
Linux, carries nothing over, so there the editor also listens at the
computer's address on Docker's network, for traces and for what the sampler
posts and for nothing else, and gives the service that name itself
(`extra_hosts`, `host-gateway`). Which of the two it is is found by asking
Docker, not guessed from the system. A firewall that lets nothing in from
Docker's networks (`ufw` with its usual rules does not) has to let that
port in: the core's log names the address and the port.

A container that was killed for running out of memory is said to have been,
with the limit it had: the log of the program never says so, and "it stopped
with code 137" sends one looking in the wrong place. The Environment card
names the values the project's `.env.example` has and nothing here gives: a
service that needs one of them fails for that reason alone.

**Profile Python code**, beside it, is off until you check it too. Checked,
a Python service started as a command gets a small sampler of the editor's:
a thread of the service's own that notes, every few milliseconds, where the
other threads stand, and posts that to the editor on this computer. It uses
only Python's standard library, needs no rights of an administrator, and
changes nothing in the project: Python imports it by itself from a folder
put first on `PYTHONPATH`. With both boxes checked the sampler starts
OpenTelemetry's instrumentation itself, because both get into a service the
same way and only one can be first. A service in a container gets the
sampler too: its folder is mounted into the container, read only.

## Size and speed in Preview

"It got bigger" and "it got slower" are said of two things: what the task
made, and what there was before. For a project that builds something or has a
benchmark, Preview has one more thing to look at, **Perf**, which puts the
two side by side. The second is the commit the task's branch left its base
at: the core keeps a copy of the project as it was then, outside the project
and taken out of git (no second working copy is registered), and runs the
very same command there. Nothing is measured by looking. Each side is built
or run when its button is pressed, in a terminal of the task, and what it
printed stays on show.

- **The size of the build.** The `build` script of a `package.json`, at the
  top of the project or in a folder right under it. The folder it writes
  (`dist`, `build`, `out`, `.next/static` and the like, or one the project
  names) is weighed as a server sends it, packed with gzip, kind by kind:
  scripts, styles, pages, pictures, fonts. Source maps are not counted. A
  build names its files after what is in them, so two builds are compared by
  the names without that mark (`assets/index-*.js`), and the files that
  differ most are listed: what the task added, what it removed, what grew.
- **Benchmarks.** The `bench…` scripts of a `package.json`, `cargo bench`,
  `go test -bench`, or a command the project names itself. What a run prints
  is read for its numbers, in the lines of Go, cargo bench, Criterion,
  benchmark.js, Vitest and hyperfine, and the two sides stand in one table.
  A benchmark is called faster or slower only when the time of a run differs
  by a tenth or more: it is one run of each, on a computer that does other
  things as well.

The copy of the base is lent the packages of the task when both ask for the
same ones (their lock files are alike). When they do not, it installs its
own first, so a package the task added is seen in the size. The copy is
removed when the task is finished for good. **Show it to the agent** puts a
table before the agent with your next message.

What is wrong is said first, in one sentence over the view: a build that
fails on a side, a benchmark that takes more time on the task. A build that
fails shows the last lines it printed, each `file:line` in them a press away
from Code, and **Ask agent to fix** gives the agent of the task the end of
the output. Each run says how long it took ("ran 6.4 s · started 14:03"),
measured by the core from the start of the command to its end. All that a
run prints is kept in a file as it prints it, until the next run on that
side; **Open the output in a terminal** opens a new shell of the task in the
panel below, which shows all of it, colours and all, then the file it is
kept in, with the shell right under it (a terminal holds only so many lines;
the file can be paged through there). The benchmarks stand as bars, each row to its own scale, with
"1.4× slower" or "37× faster" in large; a slower one comes first, with **Ask
agent to look**.

## Infrastructure in Preview

A change to a Terraform file or a manifest does nothing a page or a request
can show: it takes effect when somebody applies it. For a project that keeps
its infrastructure in its repository, Preview has a seventh thing to look at,
**Infra**. It is offered when the project has any of these files:

- **Terraform**: `*.tf` and the values in `*.tfvars`;
- **Helm**: a `Chart.yaml`, with the values and the templates next to it;
- **Kubernetes**: any other YAML that has an `apiVersion` and a `kind`;
- **Docker**: Dockerfiles and compose files;
- **CI**: `.gitlab-ci.yml` and the workflows under `.github/workflows`.

Infra lists the infrastructure files the task touched since its branch left
the base, grouped by tool, and says what each change does. It reads the files
as they were and as they are; it runs nothing for that. Terraform resources,
modules and outputs are told added, changed (with the arguments that differ)
and removed by their blocks. Kubernetes objects are told by kind and name,
with the fields a deploy turns on marked: image, replicas, resources, env and
ports. Of a Dockerfile, the base images and the exposed ports are said: an
image named through a build argument is read by what the argument holds in
the file, and a stage that starts to run as root is marked; of a
compose file, its services; of a pipeline, the jobs added, changed and
removed; of a chart, its versions and the values that differ.

What deserves a second look is marked and said why, the way dangerous
migration steps are: a resource, an object, a service or a job that is
removed; a volume or something that looks like a database touched; a
privileged container, or one that shares the node's network or files; a
secret written in plain text. A secret is named and its value is never
repeated; one that is kept encrypted (a sealed secret, a file of SOPS) or
pointed at (a variable, a reference to a vault) is not marked. What only
moved is said to have moved, not to be removed: a block that went from one
Terraform file to another of the same folder, and a file that went elsewhere
with nothing in it changed. A file that stopped being YAML is said to be
unreadable, not read as empty. The reading is by eye, not by the tools' own parsers: what it does
not recognise it leaves out, and it does not know what a provider would
replace rather than update.

A switch above the list says which files are on show. **Changed** is the
above: only what the task touched. **All** is every infrastructure file of the
project as it stands in the folder of the task, tool by tool, each with what
it holds: the resources and modules of a Terraform file, the objects of a
manifest with their images, replicas, resources and ports, the services of a
compose file, the jobs of a pipeline, the base images and ports of a
Dockerfile and who its image runs as. A file the task touched says so. What
deserves a second look in a file as it stands is marked the same way: a
privileged container, a secret written in plain text, an image that runs as
root. Until you pick one, the view shows what the task changed when it
changed something, and all of it otherwise.

**Show it to the agent** puts the whole reading that is on show before the
agent with your next message.

The view is laid out by tool. On top, how many files the task touched and how
many of their changes to look at twice; every change is a row with its mark
(added, changed, taken away, or "!" for what deserves a second look) and, for
the last, why. At the foot, what the project has, how many of its files the
task left alone, and which tools it has no file of.

The checks stand with their tool, for the folders the task touched first:
`terraform validate` and `terraform plan -lock=false -refresh=false
-input=false` for each folder of Terraform files, `helm template` for each
chart. A tool with checks and no file on show is listed for its checks. A
check runs only when you press it, in a terminal of the task, and only when
its tool is on this computer. Its row says how it last ran and what it found
("1 to add · 1 to change · 0 to destroy" of a plan, read from what it
printed) and when; its output opens under it as it comes, folds away with
**Output**, and can be shown to the agent. Nothing here ever applies, installs or upgrades
anything. A plan is asked not to lock or refresh the state, but a provider
may still want the credentials of its cloud: they are the ones of the task's
environment, as for anything else the task runs.

## Emails in Preview

An email is a page nobody opens in a browser: it is read in a mail client, in
a narrow column, often in the dark, and often with its pictures held back
until the reader allows them. For a project that keeps its emails in its
repository, Preview has one more thing to look at, **Emails**. It is offered
when the project has a template of one: an HTML file, or a file of the usual
template languages (Handlebars, Liquid, Nunjucks, EJS, ERB, Blade, Jinja,
Twig, EEx), in a place whose name says mail (`emails/`,
`app/views/user_mailer/`, `password_reset_email.html`), or any MJML file.

The templates are listed, the ones the task touched first. The one you pick
is shown at the widths mail is read at (a phone, the 600
pixels mail is written for, a wide window), side by side, in **Light** or in
**Dark**, and with its **pictures shown or held back**. A picture that lies
in the project is put into the page, so it is drawn; one at an address is
fetched as a mail client would fetch it. A frame is given the page as text
and runs nothing in it, as a mail client runs nothing, and a link in it
leads nowhere.

A template says where something is filled in when the message is sent: a
name, a link, a line that only some readers get. Those places are listed
under **Values**, above the frames, each as the template has it and each
with a place for a value of yours. Give one and the message is shown with
it, the way a reader gets it; a place with none stays as it is written
(`{{ user.name }}`). What a value is depends on the mark:

- `{{ title }}`, `<%= @url %>`, `${count}`, `*|FNAME|*` take a text. It
  goes in as text; only where the template itself says the value is safe
  (`{{ body|safe }}`, `{{{ body }}}`) does it go in as HTML. A default the
  template gives (`{{ name|default("friend") }}`) stands until you give
  another.
- `{% if show_help %}`, `{{#if paid}}` and their kin are answered
  **Yes** or **No**. A condition is not worked out, however it is written:
  you say which way it goes, and until you do it holds.
- `{% for item in items %}`, `{{#each lines}}` take a number: how many
  times that part is shown, once to begin with, and the part for "nothing
  there" at 0.
- An empty block of a layout (`{% block content %}{% endblock %}`) takes
  HTML to stand in it, so that a layout can be looked at with something
  inside.

The marks of a translation are taken off and its words stay
(`{% trans %}Sent by{% endtrans %}`, `{{ _("Hello") }}`). A template that
names a layout (`{% extends "emails/base.html" %}`) is shown inside it, its
blocks in the places the layout has for them, and a file it includes is put
in; the file is looked for beside the template, in the folders above it,
and then anywhere in the project under that name. The marks are read by
their look, which Jinja, Django, Twig, Liquid and Nunjucks share, as do
Handlebars and Mustache for theirs: no template language is asked and
nothing of the project is run. What is not understood, a line of Ruby in
`<% %>` or a tag of the project's own, is left out and listed. The values
are kept for the project, so a place that several templates name is filled
in all of them, and **Take all values away** forgets them. **As it is
written** shows the template the way its file has it.

A view that a layout is put around, and whose layout was not found, is said
to be a part of a message. MJML is not HTML yet: it is made into HTML by the project's own `mjml`
(`node_modules/.bin/mjml`), and without it the view says what to install. A
project whose emails have a preview server of their own (React Email,
Maizzle) is looked at as any running app, under Web.

Beside the frames stands what mail clients are known to do to a message
like this one, by rules that need no mail client: it weighs more than the
102 KB Gmail shows before it hides the rest; it has a script, or keeps its
styles in a file of their own, and both are taken out; pictures without an
alt, where nothing stands once pictures are held back; pictures named by a
path of this computer; nothing said of the dark, so every client decides by
itself. The first three break a message for a reader and are marked. A note
about some part of the message (the script, the sheet, each picture) shows
where the template writes that part, with **Open at line N**. A template
that is the message itself has every part on its own line. One that `mjml`
makes into the message is searched for the address of the part (what a
picture shows, what a sheet names), and gets a line only when the template
and the message both write that address exactly once; otherwise no line is
made up, and the template opens at its top.

Two presses lead out of the view. **Open the template** opens the file the
email is made from in Code. **Ask agent to change it** opens the task's
conversation with the template and all that is said of it going along with
your next message, and the box ready for what to change: the editor writes
nothing into the box itself.

Dark here is the message's own dark, what its styles say for a reader whose
system is dark. A mail client that darkens messages by itself is not
imitated, and neither is the way one client or another draws a table:
nothing is sent, and no mail client is asked.

## SEO of a page in Preview

A task that works on a site changes how search robots see it, and nobody
looks: a title goes missing, a page that used to arrive whole now builds
itself in the browser. In Preview, under **App**, the rail of
tools down the left has one more button, **SEO**, with the number of
findings of the page on show; its panel opens under the frames.
It works on the task's own service on this computer, never on the published
site, and it asks no model: everything is read off the HTML of the page and
off the answers of the addresses the page names. The page is checked when it
loads and again when the code changes, so the number is that of what you are
looking at.

A page is taken two ways. **As the server sends it**: the core asks the
task's service for the page itself and runs none of its scripts, the way
most robots do; it keeps the status, the redirects on the way, and what the
headers tell robots. **As it stands**: the document after its scripts ran,
which the page writes out of the frame that is open (the narrowest one on
show; what the tags of a page say does not depend on its width). The
findings are those of the page as it stands, since that is what a robot
that runs scripts indexes. Each is an error or a warning:

- the **title**: none or empty, or the same as on another page of the task
  that was looked at, is an error; under 15 or over about 60 characters is a
  warning;
- the **description**: none, two of them, the same as on another page, or
  over about 160 characters is a warning;
- the **canonical address**: one that points at another host, at a page
  that is not there, or at a redirect is an error; none is a warning;
- what **robots are told**: `nofollow` for the whole page, in a tag or in
  the `X-Robots-Tag` header, is a warning;
- **headings**: no `<h1>` is an error; several, or levels that skip
  (`<h2>` to `<h4>`), are warnings;
- **language**: no `<html lang>` is an error, as is an `hreflang` with a
  code that is none (`en-UK`) or a page in another language that does not
  name this one in return; several languages without `x-default` is a
  warning;
- a **picture** that carries meaning and has no `alt` is a warning;
- the tags for **shared links**: no `og:title`, `og:description` or
  `og:image` is a warning; a picture of theirs that does not answer 200 is
  an error;
- the **viewport**: none is an error, `user-scalable=no` a warning;
- **schema.org**, as JSON-LD or microdata: a block that cannot be read, or a
  Product, Article, FAQPage, Organization, Person, BreadcrumbList or WebSite
  without a field it cannot do without, is an error; a type that is not
  known is a warning. What is known of schema.org is a table beside the
  code (`crates/core/src/seo/schema.json`), a part of it and not all.

The panel has two sides. On the left, where the page stands: the count of
errors and warnings, the gravest finding and whether the task brought it,
with **Ask agent to fix all**; under it, the page as a search result shows
it, with its address, its title and its description cut where results cut
them (60 and 160 characters), or the words that say it has none, each
marked with the numbers of the findings about it. On the right, every
finding as a card, numbered as the result marks them: what is wrong, the
level, the tag it is about, a button to where it was written, and **Ask
agent to fix**, which sends that finding to the agent with its tag and file
and asks for a fix (while the agent works, it waits for its turn). **Looked
at and fine** lists, folded, the rules the page has no finding of and
whether it answered 200 without a redirect. The time of the last check
stands beside **Check again**.

**Mark the findings on the page**, over the list of findings, puts the
number of each finding on the page itself, in every frame on show: a
picture, a heading or a thing described in microdata is outlined, its
number on the outline's top right corner; what is about the page as a whole
(no title, no description, no language) has its number in the frame's top
right corner. The page script finds the element in each frame the way it
finds a picked one, by a selector it made when it wrote the page out; a
frame whose page does not have it shows nothing for it. A number pressed on
the page picks its finding in the list (the card is outlined and brought
into sight, its fold opened); **Show on the page** on a card picks it on
the page, where its outline turns solid and its element is scrolled into
sight. The numbers are there only under **As rendered**, while the panel is
open.

Where a thing was written is known in three ways, tried in order. The page
says so, as it does for "Pick an element" (frameworks and build plugins
leave it on elements in development): for the tags of the head, headings,
links, pictures without `alt`, paragraphs and items of lists, so a
paragraph a development build wrote over several lines of JSX opens on the
line it begins on. Or the server sent a file of the project byte for byte,
as a static site does, and the line is the line of that file. Or, when neither says, what the finding is about is looked for,
as written, in the task's files: the text of the title or of the
description, the address of a picture (also behind the image services of
Next.js and Nuxt), the words of a heading, the address a canonical or a
page in another language names, the type a block of schema.org describes,
the `X-Robots-Tag` a server sends. Found on one line, with what says what
it is near it (the word "title" by a title, `<h3` or `###` by a heading of
the third level), that line is the place: **Open src/pages/Tea.tsx:5**
opens the editor there. Found in several places, the card names them all,
each with its button, and picks none ("“/leaf.png” is in 2 places"); words
that stand somewhere with nothing beside them that says what they are are
named as such. What is missing has no tag: its place is the head it would
be written in, found the same way (`<head>`, `<Head>`, `<Helmet>`,
`useHead(`, `<svelte:head>`, the `metadata` of Next.js), and is said to be
around it. Only files that can make a page are read: no tests, no builds,
no packages, nothing git ignores. Found nowhere, the card says **No file is
known** and why ("“Cups” is in none of the task's files"); nothing is
guessed.

**Without JavaScript** sets the page as it was sent against the page as it
stands. It says how much of the text a reader sees is in the HTML the
server sends ("12% of the page's text is in the HTML"), and lists what
exists only after JavaScript: the title, the description, the canonical
address, what robots are told, headings, paragraphs, links and JSON-LD; a
link that has no address and works only through a script; and, as an error,
a script that says otherwise than the server did about the index or the
canonical address. Beside the list stands the page as it was sent, in a
frame that runs nothing. **Asked as** asks for the page under the name of a
browser, of Googlebot or of GPTBot: a site may answer a robot with another
page.

With a **base** running on this computer, the same page of the base is
read the same way, and the list leads with what the task did: **New with
this task**, then **Fixed by this task**; what was wrong before the task,
**As before**, is folded under them. The base is the one Run started for a
service, or the address the API view has, or one given here; its page is shown in a frame nobody sees, to be
asked how it stands. A page the base does not have is new altogether. Under
Without JavaScript the base says whether the task moved text out of the
HTML into the browser: what the base sent, the task no longer sends, and
the page still shows. Without a base, one line says so and the findings
stand as they are.

A site names itself by its published address (`https://shop.example/tea`
as its canonical), which on this computer is another host. Give **where
the site is published** and such an address is taken for the site's own
and asked on the task's service. Other sites are not asked anything unless
you allow it; then at most 6 addresses of a page are asked whether they
answer, each with a wait of 5 seconds: the picture for shared links and the
page in other languages, nothing else.

**Show it to the agent** puts the findings, or what is missing without
JavaScript, before the agent with your next message, each with its file
(or the places its text stands in);
**Write a task from this** makes them the text of a new task. **Keep it
true** writes either down as a line of "Done when" the editor checks
itself (see "What was found about the site, kept true"). One page at a
time is checked here. The whole site, with its robots.txt and its sitemap,
is gone through in Checks (see below); `noindex` on a page that is in the
sitemap is a finding of that walk.

## Indexing of a site in Checks

A search robot does not see one page, it sees a site: it reads robots.txt,
takes the sitemap, and follows the links. Checks has, under the lines of
"Done when", under **Not counted**, **Indexing**. It is
no line of "Done when". **Go through the site** walks the task's own
service the way a robot does: from the first page and from the sitemap,
every address once, with no script run. It asks no model. The walk runs
beside everything else, says how far it is, and can be stopped; what it
found stays with the task until the next walk.

What is said of the site, each an error or a warning:

- **robots.txt**, read as RFC 9309 says (groups by the robots they name,
  the longest rule deciding, `Allow` winning a tie, `*` and `$`): an error
  when the server fails over it (robots then take the whole site for
  closed) or when it closes the whole site to Googlebot, to Bingbot or to
  every robot; a warning for each line robots skip (a misspelt
  `Disallow`, a rule that does not begin with `/`, `Crawl-delay`), with the
  number of the line; an error when it names a sitemap that is not there.
  A file that is not there closes nothing and is no finding;
- the **sitemap**, a list of addresses or an index of sitemaps, read as
  sitemaps.org says: an error when it is not XML a robot can read (with the
  line and the column where it breaks), when it lists more than 50,000
  addresses or an address that is not whole, and for each address in it
  that does not answer 200, that robots.txt closes, or that keeps itself
  out of the index (`noindex`); a warning for a day of `lastmod` that has
  not come yet or cannot be read, for an address that names another page
  as canonical, for a sitemap robots.txt does not name, and for a site
  that has none;
- **answers**: an address pages link to that answers 4xx or 5xx is an
  error, as is a redirect that runs in a ring or ends at an error; a
  redirect that takes more than one step is a warning, and so is a
  redirect "for now" (302, 303, 307) between two ways of writing one
  address (another case, the closing slash, `index.html`), which is
  plainly for good;
- a **soft 404**: a page that answers 200 while its title or its main
  heading says it is not found ("404", "not found", "no such page" and a
  few more), and a service that answers 200 to an address that was made up
  to see. Both are warnings: they are told by words;
- **canonical addresses** across the site: an error for a page that names
  as canonical a page which is not canonical itself (it answers an error,
  redirects, keeps itself out of the index, is closed by robots.txt, or
  names a third page); a warning for one page that answers under two
  addresses without both naming one canonical, with what differs between
  them;
- **orphans**: a page of the sitemap that no page of the site links to, a
  warning; and a page robots may index that is not in the sitemap.

Under the findings stands the **table of addresses**, the ones with
something wrong first: what each answered and where it redirects, its
canonical, whether the sitemap lists it, whether robots.txt closes it.
Then robots.txt as it was sent, with what it closes to Googlebot, to
Bingbot and to every other robot, and the sitemaps. A finding about a line
of robots.txt or of the sitemap has **Open in code** when the server sent
a file of the task as it is.

The walk is held in. It stops after 200 addresses and 60 seconds; both are
set under **What is gone through, and how far** and kept for the project,
and a walk that was cut short says so, with how many addresses it knew and
did not ask. It then leaves unsaid what only a walk to the end can tell (a
page nothing links to). Only the task's service is asked: an address on
another host is noted and never followed. With **Ask other sites whether
the links to them answer** ticked, at most 30 links to other sites are
asked, each once and without its page being read; a redirect is not
followed. The service is the one the Preview shows or Run started, or the
address given here.

A sitemap names its addresses at the host the site is published at
(`https://shop.example/tea`), not at localhost. When nobody said where the
site is published and the addresses all name one host, that host is taken
for the site's own and asked on the task's service, and the list says so.

With a **base** running on this computer (the one SEO in the Preview
compares with), the same walk goes through the base. The list leads with
**New with this task**, then **Fixed by this task**; **As before** is
folded. Two things only the two side by side can tell are said too: a
redirect that was 301 on the base and is 302 now, and a page of the base
that answers an error with the task while nothing leads to it any more.
An address the base does not have is marked **new** in the table.
**Show it to the agent** puts all of it before the agent with your next
message; **Write a task from this** makes a task of what the task brought;
**Keep it true** writes the walk down as a line of "Done when" the editor
checks itself (see "What was found about the site, kept true").

## AI search in Checks

Assistants and AI search engines answer from pages their crawlers fetched.
Whether a site is in those answers is settled by plain things: whether the
crawler is let in, whether the server answers it, whether the text is in
the HTML, whether a passage can be lifted from the page. **AI search**,
beside Indexing, looks at those on the task's own service. **Look at the
site** asks no other site and no model.

The block shows **the page as a crawler gets it**: its text as the server
sends it, passage by passage (headings, paragraphs, items of lists, cells),
set dark on light like a page. The passages the findings are about are
marked and numbered: the date the markup does not name, the line that names
the author when the markup does not, a paragraph over 150 words, a question
heading with no short answer under it, and, where a reader meets it, a
stand-in for the text that exists only after JavaScript. A question with a
short answer right under it is shaded green. The tags of the head that tell
AI systems something (`nosnippet`) stand over the page. **As a reader sees
it** shows the text of the page after its scripts ran, from the frame the
page was shown in, with what exists only then marked; it is there only when
the page could be shown. **Ask a model what it would quote** stands over
the page.

Beside the page, under a line that says what stands in the way, **On this
page** lists the findings by their numbers, each with **Show on the page**
and, where the place is known exactly, **Open** with the file and line: the
page script's word for an element, the line of a file the server sent as
it is, or the one line of the task's files the text stands on (the ways SEO
in the Preview places a finding). The page script marks paragraphs and
items of lists too, so a paragraph that a React development build wrote
over several lines of JSX opens on the line it begins on. A finding about
something missing has no line. Notes about nothing on the page are listed
under **Worth knowing**; the rules the page passes are named under **As
they should be**, and **All rules** opens every line with why it matters. **Who gets this
page** names the crawlers turned away at the door and counts the others
(read it, closed by robots.txt); **All 18** opens the table. **llms.txt**
and **Better with this task** are folds; **Draft llms.txt** is beside the
first. **Ask agent to fix all** sends the errors and the warnings to the
task's agent, each with its file and line where one is known.

- **Crawlers.** For each known crawler of an AI company the table (behind
  **All 18**) says what
  robots.txt tells it (let in, closed, or kept from some of the routes the
  sitemap and the pages name) and what the server answered when the first
  page and one more were asked for under its name, set against what a
  browser gets. A crawler robots.txt lets in and the server turns away,
  with a 403 or with a page that asks whether it is human, is an error: a
  firewall does that, and nobody sees it. A crawler the site closes by
  robots.txt is said and is no fault. The rows stand under what each
  crawler is for: **AI search** (they build the index answers come from),
  **Acting for a person** (they fetch a page when somebody asks about it),
  **Training**. Which crawlers are known, what each is for and what each
  calls itself is a list beside the code
  (`crates/core/src/seo/crawlers.json`), eighteen today; its first lines
  say that it is to be kept current.
- **What the page tells AI systems**: `noai`, `noimageai`, `nosnippet` and
  `noindex` in its robots tags and its `X-Robots-Tag` headers, and a tag
  for one crawler by name. These are notes, not errors.
- **Its text without JavaScript.** The page is shown in a frame nobody
  sees and read as it stands, so the block can say how much of the text a
  reader sees is in the HTML the server sends: under 50% is an error, under
  90% a warning. Nearly every AI crawler runs no scripts.
- **llms.txt** and **llms-full.txt**: whether each is there; the first read
  by the format it is proposed in (a title, a summary, sections of links),
  with a warning for each line that is not what the format asks for; an
  error for a link that does not answer 200; a warning for a link named as
  Markdown (`page.md`) that the server answers with HTML. Links to other
  sites are asked only with the box under Indexing ticked, ten at most. A
  site without the file is told so in a note: it is a proposal, not a
  standard. When the server sends a file of the task as `/llms.txt` or
  `/robots.txt`, a line of llms.txt and the rule that keeps a crawler out
  open at their line.
- **How quotable the page is**, by ten rules, each a line with why it
  matters: one main heading; sections under `<h2>` and `<h3>`; a short
  answer (up to 80 words) right under a heading that is a question; lists
  or tables; no paragraph over 150 words; the author, in the markup and in
  the text; the dates, in the markup and in the text; links to sources on
  other sites; Article, Organization, Person or FAQPage in schema.org;
  numbers in the text and not only in a picture that is a chart by its
  name. The page is read as the server sends it. There is no score: a
  number out of a hundred would hide which line it came from.

With a **base**, a crawler that stands otherwise than on the base and a
line the base does not have are marked **new**, and **Better with this
task** lists what the task mended. **Show it to the agent**, **Write a
task from this** and **Keep it true** work as under Indexing.

Two buttons are for a model, and neither calls one: the editor has no
model of its own. **Draft llms.txt** writes a message that asks the
task's agent to draft the file from the pages of the site (their
addresses, titles and headings, found by a short walk); **Ask a model what
it would quote** writes one that asks the agent to answer 3 to 5 questions from the text of
the page alone and to quote the paragraphs it used. The message is shown,
to be changed or dropped, with the note that sending it spends the agent's
tokens like any other message. What it will cost cannot be known before
the answer, and no figure is made up; the head of the conversation shows
what the task has cost so far.

## Speed of a page in Preview

How fast a page loads is one of the things a search engine ranks it by, and
a task changes it without anybody looking: a picture loses its sizes, a
script lands in the head, a banner comes late and pushes the text down. In
Preview, under **App**, the rail of tools has a button **Speed**
under SEO, with how many of the three numbers Google ranks by are not good.
It opens a panel under the frames with **Measure**, which loads the page on
show for real, several times, and says what the browser itself reported:

- **LCP**: when the largest thing on the first screen was drawn, and which
  element that is;
- **CLS**: how much moved by itself while the page loaded, and which
  elements moved, by how many pixels;
- **TBT**: for how long scripts kept the page from answering, and the
  longest stretches of it. How long a real tap waits (INP) needs a person
  who taps; the blocking time stands in for it, as it does in every
  measurement made in a laboratory;
- **FCP** and **TTFB**: when the first text or picture was drawn, and when
  the first byte of the page came;
- **what the page weighed**, as it came over the network: the page itself,
  scripts, style sheets, pictures, fonts and the rest, with the number of
  requests of each;
- **the usual causes** it shows: pictures without `width` and `height`
  (which move what stands below them), scripts and style sheets the browser
  waited for before it drew anything, fonts without `font-display` that the
  page really asked for, pictures below the first screen that are loaded
  with the page, and pictures of 20 KB or more that are a JPEG, a PNG or a
  GIF. Each names the things it is about, with their weight.

What a measurement came to is laid out from the top down. The head says
how the numbers were made and when ("5 loads in Chrome, in turns with the
base · 14:32") beside **Measure again**. Then the number that most wants
looking at, in one sentence of what happened: "At 2.3 s 3 things moved 75
pixels down", "Scripts keep the page from answering for 450 ms", or
"Every number is good" when none is worse than Google's thresholds or than
the base allows; under it its rating with the thresholds, how it stands
against the base, and the longest stretch a script held the page for. A
tile for each of the five numbers follows: the value, what it means in
words, the spread of the loads and the base with the allowance, edged in
the colour of its rating. Under the tiles is **the middle load on a line
of time**: the one of the loads whose LCP is the middle one, as the page's
own clock told it. Each request it made is a bar from when it went to when
the last of its answer came; what no load of the base asked for is marked
**new with this task**; above the line stand the first paint, the largest
paint and the largest shift with its time; below the requests are the
stretches scripts held the page for (with the TBT of that load) and the
base's own largest paint and shift, loaded in turns. A page that makes
more than twelve requests shows the page itself, those new with the task,
those that failed and the longest, with **Show all** for the rest. The
times are the page's own (Resource Timing), so they are on the same clock
as the paints and the shifts; a request of a frame inside the page, or one
that was sent on to another address, is counted but not drawn.

The page is loaded in the Chrome, Chromium or Edge of this computer, the
one screenshots are taken with: started without a window, with a profile of
its own that is thrown away, and stopped when the measurement is over,
however it ended. It is not measured in the frames of the Preview: the
desktop app shows them with the system's own engine, which on a Mac does
not report these numbers. So a measurement is the page loaded anew, not
signed in, and whatever the page asks of other sites is asked, as in any
browser. Only the task's own service, and the base, are loaded. A computer
without such a browser says so in the panel and names what to install;
nothing else depends on it. Nothing is downloaded for any of this.

There are two **profiles**, with the numbers Lighthouse measures by, so a
number from here can be set beside one from there:

| Profile | Screen                 | Network                                                            | Processor      |
| ------- | ---------------------- | ------------------------------------------------------------------ | -------------- |
| Mobile  | 412 by 823, as a phone | every answer waits 562.5 ms, then 1.47 Mbit/s down, 0.68 Mbit/s up | 4 times slower |
| Desktop | 1350 by 940            | as it is                                                           | as it is       |

The page is loaded 5 times (3 to 9 can be asked for), each time in a page
that has seen nothing before: no cache, no cookies. One more load comes
first and is not counted: a browser draws its first page slower than its
later ones, and a dev server builds a page the first time it is asked for
it. A load ends 2 seconds after the page has loaded and nothing it asked
for is on its way, or after 45 seconds for a page that never goes quiet;
what a page does a moment after it loaded is part of how it loads. For each
number the **middle load** is told, with the best and the worst beside it.
Loads that disagree say so instead of pretending: of five loads or more the
best and the worst are set aside, and when the rest still lie further apart
than a quarter of their middle (or 50 ms, or 0.02 of a shift, for numbers
near nothing), the panel says that they are too far apart to trust.

With a **base** running on this computer (the one the SEO check compares
with: started by Run, known to the API view, or given under SEO), the same
page of the base is loaded in the same measurement, in turns with the
task's, and who goes first changes with every round: whatever else loads
the computer falls on both alike. Each number is then compared with the
base's and with nothing else: "the base 1.6 s: slower by 19%, more than
the 10% allowed". By how much the task may be worse is kept for the
project, 10% unless you say otherwise, and decides what is marked; a
difference under 20 ms, or under 0.01 of a shift, is called the same,
whatever share of the base it is. Each cause is marked as new with the
task or as it was before, and what the base does and the task no longer
does is listed as mended. Without a base the numbers stand against the
thresholds Google publishes (2.5 s and 4 s for LCP, 0.1 and 0.25 for CLS;
200 ms and 600 ms for TBT are Lighthouse's), in three steps that are said
in a word as well as shown in a colour: Good, Needs work, Poor.

After a measurement the three numbers stand as small marks at the head of
the frames: the phone's on the frames narrower than 768 pixels, the
desktop's on the wider ones, and only while the frames show the page that
was measured. **Show on the page** outlines the largest thing and what
moved in every frame, each named in words. The elements are found in the
frames by the same selector "Pick an element" writes, and where one was
written comes from there too: **Open in code** when the page says the file
and the line, **No file is known** when it does not, and a line that says
so when the frames do not have the element at all (a banner only the
measured page showed). **Ask <agent> to fix**, there when a number is
worse than the base allows or not good, sends the task's agent the numbers
to mend, what to keep as it is, and everything that was measured with the
elements and their files; **Show it to the agent** puts the same before
the agent with your next message instead; **Write a task from this** makes
them the text of a new task, with what done means; **Keep it true** writes
the numbers down as a line of "Done when" (see "What was found about the
site, kept true").

A measurement goes on in the core when the window is closed or loaded
anew, and can be stopped; what was gathered before the stop is told. One
page is measured at a time on a computer: two would slow each other down.
These are numbers of a laboratory, of this computer and of a dev server:
they tell a task from its base, and say nothing certain about the visitors
of the published site, whose numbers only they can give.

## What was found about the site, kept true

What the Preview and Checks find about the site a task serves is looked at
once, by a person who thought of it. **Keep it true**, under what each of
them found, writes it down as a line of **Done when**: a check beside the
project's lint and tests, kept as one line a person can read, the way a
budget over a set of requests is (see "A service in Preview"). The line is
shown before the press, and "Change what it asks" changes it first. There
are five kinds:

- the SEO of a page, from the SEO panel:
  `seo "/pricing": no new errors, canonical and title as the base`;
- the page without JavaScript, from the same panel under "Without
  JavaScript":
  `nojs "/pricing": at least 90 % of the text in the HTML, nothing moved out of the HTML`;
- the walk through the site, from Indexing: `indexing: no new errors`;
- AI search:
  `geo: GPTBot, ClaudeBot and PerplexityBot are allowed; llms.txt links answer 200`;
- the speed of a page, from the Speed panel:
  `vitals "/" mobile: LCP not slower than the base by more than 10 %, CLS ≤ 0.1`.

"No new errors" counts what the task brought; "no errors" counts every one,
and the same goes for warnings. A crawler is allowed when robots.txt keeps
it from no route and the server does not turn it away. A number of a load
is held to the base by a percentage (the same arithmetic as the Speed
panel's, with the line's own percent) or to a number (`LCP ≤ 2.5 s`,
`TBT ≤ 200 ms`). A line typed into "Add a line" and added as a command is
taken for what it is, and one that does not read says why.

No command of the project runs for such a line: the editor looks itself,
on the task's own service, wherever that is known to answer (the address
given in Checks, the app the Preview shows or last showed, what Run
serves), with the Preview open or not. It reads the page with the base's
page beside it, walks the site, asks for pages under the crawlers' names,
or loads the page in a browser, and what it found is what the panel of
that kind shows afterwards. To see a page as a reader sees it, the editor
loads it in Chrome, Chromium or Edge without a window; without one of
them a page is read as its server sends it, which the check says, and a
line about the page without JavaScript fails saying what to install. One
line at a time loads pages in a browser, and a measurement waits for its
turn, so "Run all" takes as long as the pages take one after another:
half a minute to two minutes for each measured page.

A line that does not hold says what failed in words: each finding with
whether the task brought it, the table of addresses of a walk, the table
of numbers of a measurement with the base's beside them, the crawler that
is kept out, the link of llms.txt that is dead. A finding written in a
file of the task opens that file at the line, like a problem a linter
names. "Send to the agent" hands all of it over. What is new with a task
cannot be told without a base: a line that asks for it then fails, and
says to start the base branch or to give its address. A verdict on the
speed that rests on loads which overlap or disagree fails and says to run
it again before trusting it.

**The project's set.** In Health, in the row "Pages checked on each task",
each project has a set, opened under the row with "Set up" or "Edit": the pages to check, which of the five kinds every task gets,
and how strictly (the share of a page's text that must be in the HTML, by
how many percent the largest paint may be slower than the base's, the most
a page may shift, the phone or the desktop, the crawlers that must stay
let in). The lines are written from the set each time they are asked for,
so a task that begins later has them from its first moment and a
threshold changed in the set is changed in every task. The set says which
tasks get them: every task, or **a task that changes the frontend**. A
machine tells that by the files: a task changes the frontend when a file
that differs from the commit its branch left the base branch at
(committed, not committed, or new) matches one of the project's patterns.
The list starts with what a page is made of (`*.html`, `*.css`, `*.tsx`,
`*.vue`, pictures and fonts, `public/**`, `robots.txt`, `llms.txt` and the
like, without tests and `docs/**`) and is the project's to change. In a
task that has changed none of them the lines stand in Checks, off, saying
so, and do not count; they turn on with the first such file. A task
without git gets them, since nothing can be told of it. Any line is
turned on or off for one task in its Checks, whatever the set says, and a
line kept by hand follows the same rule but is on in the task it was kept
from.

**Write a task from this**, in the same four places, writes the first
line of the new task's "Done when" as one of these lines, from the
findings and by no hand: `seo "/pricing": no errors, no warnings`. The
task brings it along as a check of its own, in that task alone. Nothing
runs before the task is started.

**In the merge request.** The description the request card offers ends
with "SEO / AI search / Vitals: was → is": for every page that was
checked its errors and warnings on the base and now, and the share of its
text that is in the HTML; the walk through the site; AI search, with the
crawlers that stand otherwise than on the base; and LCP, CLS and TBT of
every measured page, the base's number before the task's. It is written
from what was last found for the task, by a line or by a press, says
which of it was looked at before the newest commit, and can be changed
before the request is opened. The agent does not write it and no model is
asked.

## A limit on the processor

Several tasks at work are several agents, and each starts things of its own:
tests, builds, local servers. The agent itself mostly waits for its model;
what it started is what fills the machine. Settings → The computer has a
limit for that: no limit, 50%, 70%, 90% or a number of your own, as a share
of all processors together. 100% limits nothing and only shows the load.

With a limit set the core looks at the machine every three seconds. It asks
the system how busy all processors are, and how much processor time the
processes of each task used: the agent with every command it started, the
task's terminals, the checks of "Done when". The time of children that have
ended is counted with their parent, so a build made of a thousand short
compiler runs is not mistaken for an idle one. What an agent or a terminal
leaves running in the background is the task's as well, though nothing
ties it to them any more: everything the editor starts for a task carries
the task's id in its environment (`AE_TASK`), and a process with that mark
is counted with the task, as "what it left running in the background". (A
real agent runs each command in a session of its own, so a server it sends
to the background would otherwise look like somebody else's program, and
the editor would have nobody to ask.) The containers of a task's
services count as the task's too: Docker is asked what they take, every few
looks, and only about the compose project the Run tab started for a task.
Everything else on the computer is one number. The load is the average over half a minute, so a
short burst is no reason to act.

- **In the header** stand the load and the limit, "72% / 70%", and how many
  tasks are held back. A press opens what each task takes, what everything
  else takes, what is held back with the numbers behind it, and "Let it go
  on" for each.
- **Over the limit for twenty seconds** the editor takes one step, then
  waits half a minute to see what the step did before it takes the next:
  1. Nothing new is started by the editor itself. An automation that is due
     waits, checks an automation wanted start when the load is down. A task
     you start yourself starts all the same and says what the load is. A
     race you start begins with one agent; the others are named as waiting
     in the race's view and join the same race by themselves when the load
     is down, also after a restart of the editor.
  2. For one task at a time, those an automation or a race started first,
     then the heaviest: its agent is asked, once per overload and after its
     turn, to stop servers it does not need and to run fewer tests at once.
     What goes is the agent's decision.
  3. The task's busy commands are slowed down: on macOS they are put in the
     system's background class, which keeps them running on the cores the
     system keeps for work that can wait, and can be undone. The busy
     containers of its services are left half of the processor they were
     taking (`docker update`), and get back what they had when the task is
     let go; what each had is written down first, so a container never
     stays limited because the editor was closed or fell over. Nothing
     stops, and no container but a task's own is ever changed.
  4. The task's next turn is held: the turn under way finishes, and the next
     step of a team begins when the load falls.
- **Never held back:** the task a window shows, the last task that is
  working, a task that waits for your answer (its commands may still be
  slowed), and a task you let go by hand or wrote to.
- **A task that matters** is marked "Important" on its row in the header's
  panel. Its turn to be held back comes after every task without the mark,
  whatever it takes; it is last in the queue, not out of it.
- **On battery** the limit on the processor can be twenty points lower: the
  switch "A lower limit on battery" under the limit. A limit of 70% is then
  50% while the computer runs on its battery and 70% again when it is
  plugged in; the header shows the limit that counts and says why. What the
  computer draws its power from is asked every half a minute (`pmset` on
  macOS, `/sys/class/power_supply` on Linux).
- **Under the limit by ten points for half a minute** the tasks are let go
  one by one, the last one held first. No task is held longer than ten
  minutes: then it goes on and the next one takes its place.
- **Every step is a line in the task's conversation** with the numbers:
  "Held by the editor after this turn: the processor has been above your
  limit of 70% for 40 s (82% now), and what this task runs took 35% of the
  machine". A held task says "held back" on the rail.
- **Agents know.** Each agent is told the limit once, with the project's
  rules, and the editor's tool `machine_load` tells an agent the load, the
  limit and its own share whenever it asks, without interrupting anybody.

**Memory has a limit of its own**, the row under the one for the processor.
It is for two pools, each by itself: the memory of the computer (what is
neither free nor handed over the moment it is asked for), and the memory
Docker has for its containers where Docker keeps a virtual machine of a set
size, in which containers run out of memory long before the computer does.
A task's part of the computer's memory is what its processes hold; its part
of Docker's is what its containers hold, and how full Docker is counts every
container in it, whoever started it, by reading their numbers. The header
shows the fuller pool beside the processor, "72% / 70% · mem 91% / 80%", and
the panel each pool with what holds it. The editor goes by whatever is
furthest over its limit, and takes the same steps with one difference:
slowing things down frees no memory, so for memory nothing is slowed. What
is left is to start nothing new, to ask the agent of the task that holds
most to stop what it does not need, and to hold that task's next turn. A
computer keeps its memory well filled on purpose, macOS most of all: it is
worth watching the number for a while before choosing a limit.

What is not there yet: processes and containers are never frozen and
services never stopped for the load, which for memory are the steps that
would free the most; an agent that runs in a terminal is not asked. Measuring works on macOS and Linux and is not there on Windows;
slowing a process down and putting it back is macOS only, because a lowered
priority cannot be raised again by an ordinary user.

## A package in Preview

A library and a command-line tool have users of another kind: other people's
code, and other people's shells. For them Preview has **Package**, with two
things to look at. It is offered when the README has commands to run, or
when the task changed something the code hands out.

**What the code hands out.** The files the task touched are read as they
were where its branch left the base and as they are, and what each hands
out to the code that uses it is compared. "Hands out" is read by the rules
of the language: `export` in JavaScript and TypeScript, `pub` in Rust, a
name without a leading underscore (or one listed in `__all__`) in Python, a
capital first letter in Go. A function is kept by its head, up to its body;
a constant up to its value; a type, an interface, a struct, an enum and a
trait whole, because what is inside them is what their users lean on. The
differences are told by what they do to those users: what was taken away
**breaks** them; what takes or gives something else, and what moved to
another file, is **worth a look**; what was added is **new**. Another body
of a function and another value of a constant are no difference. Tests,
benchmarks and examples are left out. It is read by eye, with the scanners
of the Map, not compiled: what a package hands on to its users through
other files is not followed, and neither are types.

**The examples of the README.** The blocks of commands a reader would paste
into a shell: a block written for one (`sh`, `bash`, `console`), or one whose
commands stand behind a `$`. Where a block shows what a command prints, only
the lines behind a `$` are commands. Each example runs when you press it, in
a terminal of the task, at the top of the project, on the files as the task
left them, and what it prints is shown. An example the task wrote is marked.
One that reaches outside the project (it installs something on this
computer, publishes or pushes, removes files, asks to be an administrator,
or runs a script fetched from the net) says so, and runs only when it is
asked for twice.

**Show it to the agent** puts the list of differences, or an example with
how it ended and what it printed, before the agent with your next message.

The view is laid out as **What users get**, **README examples** and **Before
it goes out**. Over them stand the package's name, version and kind, read from
its manifest (`package.json`, `Cargo.toml`, `pyproject.toml` or `go.mod`), and
its files one press away: the manifest opens at its version, the changelog at
its newest entry, and the README. Each name that is handed out opens where it
is defined; one that was taken away says the line it was on in the base.
**Run all** runs the examples one after another, leaving the ones that reach
outside the project for you to press twice; a failed example says the line of
the README it stands on and **Ask agent to fix it** sends it with what it
printed.

**Before it goes out** says the version that tells the users what the task
does to them (what is taken away raises the first number, or the second
before 1.0; what is changed or added, the second), and whether the task wrote
in the changelog. For an npm package with a name and a version, **See what
goes in the package** runs `npm pack --dry-run`, and **Try it in a fresh
project** packs it into a temporary folder, installs it into a new project
there and loads it as its users would, printing what it hands out (its
dependencies are fetched from the registry, nothing is installed in the
project). For a Rust crate they are `cargo package --list --allow-dirty` and
`cargo package --allow-dirty`. Nothing here publishes. **Ask agent to raise it
to … and write the changelog** sends the agent what the task changes for the
package's users.

## What goes with a message

Under the conversation, **Attach** opens a menu of everything a message can
carry besides its words. What was added waits above the box as a small card
that says what it is and how much of it there is, with a × to leave it out.
It stays there through a look at another task, and comes back, with the words,
when a message did not go. A message that carries something needs no words.

| What                              | How it is added                                                                                                                                                         | How it reaches the agent                                                                                                                                                                                                                              |
| --------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A file or a folder of the project | `@` in the message box and a part of its name; "A file or folder of the project…" in the menu; "Add to your message" on a row of the tree or on a tab; a row dragged from the tree onto the box | Nothing is copied: the agent gets a link to where it is in the task's folder (`resource_link` with a `file://` address). Every agent that speaks the protocol must take one                                                                           |
| A picture                         | Pasted, dropped onto the box, or picked in "A file from your computer…"                                                                                                 | As before: the picture itself, to an agent that says it takes images; PNG, JPEG, GIF and WebP, five of up to 5 MB                                                                                                                                     |
| Any other file from the computer  | "A file from your computer…", pasted, or dropped onto the box                                                                                                           | The core keeps a copy next to the pictures. Sound goes as sound, to an agent that says it takes it. Text up to 256 KB goes whole: as a resource beside the message to an agent that takes those (`embeddedContext`), else written into the message under its name. Anything else, and longer text, is a link to the kept copy |
| Long text that is pasted          | A paste of more than 2,000 letters or 40 lines becomes "Pasted text · 60 lines" instead of filling the box. "Put it into the box" makes it plain text after all         | The way a text file goes                                                                                                                                                                                                                              |
| The problems                      | "The problems of this file", "All the problems the editor shows"; `@problems`                                                                                           | As text: file, line, what is wrong and who says so, 200 of them at most                                                                                                                                                                               |
| What a terminal printed           | "What Terminal printed" in the menu; `@terminal`; "Add the output to your message" in the terminal's own menu                                                           | As text: its last 200 lines, as they stand on its screen                                                                                                                                                                                              |
| The changes so far                | "The changes so far"; `@changes`                                                                                                                                        | As text: one patch of everything the task changed since its branch left the one it started from, committed or not, with the new files git does not know yet. Cut at 64 KB, and says so with the command that shows the rest                            |
| A commit                          | "A commit…" lists the twenty newest the task stands on                                                                                                                  | In words: its id and its first line. The agent has git and looks itself                                                                                                                                                                               |

What the editor knows is gathered at the moment it is added, not when the
message is sent: the card says how much there is, and what goes is what was on
screen then. A program in a terminal is typed to, so it gets words only: a
file of the project by its path, a kept file by where its copy is, text up to
4 KB typed in and longer text as a kept file. Pictures and sound are refused
for it in words, as before.

`@` opens a list over the box: the files of the project by a part of their
name (the search over files), the folders on the way to them, and "Problems",
"Terminal" and "Changes". Before anything is typed after it, the list holds the
open files. The keyboard stays in the box: the arrows move, Enter or Tab takes
a line and takes the `@word` out of the text, Escape closes the list and leaves
the text alone, and the list then stays closed for that word. Enter does not
send while the list is open. An `@` inside a word or an address opens nothing.

`/` in an empty box lists the commands the agent says it knows, each with
what it does and what it wants after it; taking one puts `/name ` into the
box. A message that begins with such a command reaches the agent with the
command in front, as it was typed: what the editor adds to a message (the
project's rules, the plan, what was said before) follows it as a part of its
own instead of standing before it.

A message in the conversation shows what went with it. A file of the project
opens in the editor, a commit in Changes. A kept file opens in a new tab, and
nothing in it can run there: text is served as plain text whatever it holds (a
page of HTML and an SVG are text here), everything else only as a file to
save. The history holds names and sizes, never the files; a new agent that is
told the conversation again is told what went with each message by name. Kept
files go with the task when it is archived.

The core checks all of it again, and before anything is kept or sent: a path
must be inside the task's folder once links and `..` are followed, and be
there; a file must arrive whole and not be empty; 20 things in a message,
pictures aside; a file up to 5 MB and all of them 10 MB; 512 KB of text that
goes whole with one message. What the agent cannot take is refused with the agent's name
and what to do instead. One thing that cannot go holds back the whole message,
and nothing of it is left behind.

In the desktop app a file dragged from the Finder reaches the page because the
app's own handler for drops is turned off; a file let go anywhere but on the
message box is refused for the whole window. Not checked: the drop in the
desktop app itself (tried in Chromium and WebKit, where the drop is made up by
the test), and any real agent. What Claude, Codex or Gemini do with a link, a
resource or sound has not been tried; "Try it" in Settings says what each of
them says it takes.

## Context menus

A right click opens a menu of the editor's own, about the thing under the
pointer. The system's menu ("Back", "Reload", "Ask Siri", "Look Up") is shown
in one place only: a plain box to type into, such as the message box, where its
spelling and its paste are the right ones. Everywhere else it is kept away; a
place that has nothing to offer opens no menu at all. Text that is selected can
be copied from the menu wherever it is, and so can a link and a block of code.

The groups stand in the same order in every menu, with a line between them:
open or go · make something new · change what is there · the clipboard · the
agent · how things are shown · what cannot be taken back, in red. An item shows
the keys that do the same. One that cannot be chosen right now is still listed
and says why ("Nothing is selected"). An item that would lose something is
never done from the menu at once: "Delete…" and "Revert…" make the first press
of the row's own button, which then asks, and the keyboard is on the question.

The Menu key and Shift+F10 open the menu of whatever has the keyboard, with the
first item picked (in a terminal only the Menu key: Shift+F10 belongs to the
program that runs there). The arrows go up and down and round the ends, Home
and End to the ends, a letter to the next item that starts with it, Enter
chooses, Escape or Tab closes. A press anywhere else, a turn of the wheel,
another size of the window, leaving the window or the screen close it too, and
the keyboard goes back to where it was. The menu never leaves the window: near
an edge it opens to the other side of the pointer.

| Where                                  | What the menu offers                                                                                                                                                                                                                              |
| -------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| File tree: a file                      | Open · New file…, New folder… (next to it) · Rename…, Keep what the agent wrote · Copy the path, Copy the path from the project · Add to your message · Fold every folder · Undo what the agent wrote, Delete…                                    |
| File tree: a folder                    | New file…, New folder… (inside it) · Rename… · Copy the path, Copy the path from the project · Add to your message · Find in this folder…, Fold every folder · Delete…                                                                                                  |
| File tree: the ground                  | New file…, New folder… · Copy the path of the folder · Fold every folder                                                                                                                                                                          |
| "Changed" list: a file                 | Open · Keep what the agent wrote · the two paths · Undo what the agent wrote. A deleted file: Put back · the two paths                                                                                                                            |
| The tab of an open file                | Show its changes (when it is not committed) · Save, Keep what the agent wrote · the two paths · Add to your message · Close, Close the others, Close the ones to the right, Close the saved ones, Close all · Undo what the agent wrote           |
| The code                               | Go to definition (where a language server answers) · Save, Keep what the agent wrote in this file (on a line of the agent) · Cut, Copy, Paste, Select all · Ask the agent about the selection, or about this line · Find…, Find in the project… (the selection, when it is on one line) · Undo what the agent wrote in this file |
| Find in the project: a line that was found | Open (with the match selected) · Replace (while "Replace with" is shown) · Copy the line, Copy the path, Copy the path from the project · Leave it out of the list                                                                           |
| Find in the project: a file with matches   | Open (at its first match) · Replace all in this file (while "Replace with" is shown) · Copy the path, Copy the path from the project · Leave the file out of the list                                                                         |
| Conversation: what you said            | Copy the message                                                                                                                                                                                                                                  |
| Conversation: an answer, a note        | Copy the answer (as written, with its Markdown), Copy the note; on a file it names: Open the file · the two paths                                                                                                                                 |
| Conversation: a step, "You edited …"   | Open the file · the two paths; for a command: Copy the command                                                                                                                                                                                    |
| The message box, any box to type into  | The system's own menu                                                                                                                                                                                                                             |
| "Attach" under the conversation        | A file or folder of the project…, A file from your computer… · The problems of the file in front, All the problems the editor shows, What a terminal printed · The changes so far, A commit… (see "What goes with a message")                    |
| A terminal                             | New terminal · Copy, Paste, Select all · Add the output to your message · Clear · Close this terminal                                                                                                                                             |
| The tab of a terminal                  | Show this terminal · New terminal · Close this terminal                                                                                                                                                                                           |
| Plan: a block                          | Add a step after it · Rename…, I will do it myself or Give it back, Add it to the plan and Not needed for a proposed one · Copy its name · Build this block · Remove                                                                              |
| Plan: the ground                       | Add a step, Add a question, Add a note · Tidy up                                                                                                                                                                                                  |
| Changes: a file                        | Show its changes, Open in the editor · Leave it out of the commit or Put it into the commit · the two paths · Revert…                                                                                                                             |
| Changes: a change, a line of it        | Open in the editor (at this line) · Leave this change out of the commit or Put it in · Copy the line · Ask the agent about this line · Revert this change…                                                                                        |
| Changes: a commit                      | Show what it changed · Copy its hash, Copy its subject · Undo (not pushed) or Revert… (pushed, under the request)                                                                                                                                 |
| A task: Home, the rail, the dock, any link to it | Open, Open its changes · Stop this turn · Copy the title, Copy the name of its branch · what Home offers for its stage: Archive, Clean up, or Merge and finish (on Home)                                                                |
| A project: the rail, the dock          | Show only its tasks on Home · Put into a folder… · Copy the path of its folder                                                                                                                                                                    |
| Issues: an issue                       | Read it here, Open it in the tracker · Start a task on it · Copy its key, Copy its title, Copy the link                                                                                                                                           |
| Checks: a check                        | Show what it printed · Run or Stop, Turn off for this project · Copy the command · Ask agent to fix (a failed one) · Remove (one of your own)                                                                                                     |
| Checks: a line of "Done when"          | Show it · Yes, this is done or Not done after all · Copy the line · Remove                                                                                                                                                                        |
| Map: a file, a definition, a box       | Open the file · the two paths                                                                                                                                                                                                                     |
| Health: a finding                      | Start a task that fixes it · Ignore · Copy what is missing                                                                                                                                                                                        |
| Automations: an automation             | Run now (one that goes by the clock) · Turn on or Turn off · Remove (one of your own)                                                                                                                                                             |
| Anywhere else                          | Copy for selected text · Open the link in the browser, Copy the link for a link out of the app · Copy the code block · and nothing where there is nothing of these                                                                                |

"Add to your message" and "Add the output to your message" are not offered in
a task that is worked on by hand: there is nobody to write to.

Every item calls what a button or a key already does; the menu is another way
to it. The tabs of the open files are the one place with moves of their own:
each closing item closes its tabs one after another the way a tab's × does, so
a file with edits is saved as it closes, nobody is asked once per tab, and a
file that could not be saved (it changed on disk meanwhile) keeps its tab and
says why. A click with the wheel on a tab closes it like its ×, in the row of
open files and in the row of terminals.

"Paste" needs the text of the clipboard, and a script in a web view may not
simply read it: the web view of the desktop app on a Mac answers with a "Paste"
bubble the user has to press each time, or refuses. So in the desktop app the
app itself reads the clipboard (`clipboard.read`, answered only to the app's own
window and only while that window is in front) and "Paste" pastes at once, in
the code and in a terminal. In a browser there is only the browser's way: it
asks once (Chrome) or each time (Safari, Firefox), and where it says no a line
at the foot of the window says to paste with the keyboard. A browser that
offers no way at all gets no "Paste" item.

A Mac selects the word under a right click. In a text that is read (a message,
an answer) that word can then be copied from the menu; on a button, a tab or
the name of a file the mark is taken away again, and in the code a right click
is a place for the caret, as in other code editors.

What a page shown in Preview does on a right click is that page's business: it
is the user's own app in a frame, and the editor does not reach into it.

## Home and Issues

**Home** shows every task as a board or as a list ("Board" / "List" at its
head; the choice is kept in the browser). The board has four columns, by
what a task needs from you:

- **Needs you**: an agent asks before it acts (answered right on the card),
  the checks of its request failed ("Ask agent to fix" tells the agent which
  jobs failed, as far as the pipeline says), jobs of its pipeline wait for a
  person, or the agent finished and it is your turn ("Reply", "Archive").
- **Working**: an agent is at it ("Stop this turn"); under "Waits for others"
  the ones whose checks run on the host; under "By hand" the ones nobody but
  you works on.
- **Ready to merge**: its request passed its checks and nothing stands in its
  way ("Merge and finish", or "Merge and finish all N" for the column).
- **Done today**: what was merged from the editor and archived today, with
  the time of the merge ("Earlier this week: N more" shows the rest of the
  week), and what is merged but not cleaned up yet ("Clean up").

A card says how the task stands, its name (which opens it), its project and
agent, the buttons of its issue and its request, where it stands (the
agent's last words, the checks, the step of its plan) and what can be done.
Columns with the fewest tasks fold into a narrow rail when room is short; a
rail opens again when pressed. The list has the same groups, a row per task.
The project switch, "Set up with an agent" and "Bring in a conversation"
are at the head, the new task under it.

A new task starts on a branch of its own, made from what the project has
checked out. **Start from** beside the project picks instead **A merge
request** (the project's open pull or merge requests, read through `gh` or
`glab`: number, title, who opened it, its branch and where it goes, draft or
not) or **A branch** (the project's branches here and on its remote, fetched
first, the latest committed to first, each with its last commit). The task
then works on that very branch in a copy of the code of its own, and a
request is its own from the start: its card in Changes, its preview, its
checks, and a push goes into it. A branch that has an open request goes on
with that request. The text may be left empty: the agent is then told to go
on with the request, from its title and description, or with the branch,
from its last commit. A branch an open task works on already is not opened
a second time: that task is named, with **Open that task**; nor is a branch
another folder has checked out. A race from a request or a branch starts
every agent from it, each on a branch of its own, and the result that is
kept is compared with it.

**Issues** is a list with the sources at its left, or a board. The list has
every source with its count (each project with its tracker, the issues
assigned to you in Linear and in Jira, Sentry's errors), where Linear, Jira and
Sentry are connected, the filters "Without a task" and "Has a request", and when it
last synced. Each issue is a row: its key (a button that opens it at the
right), its name and labels, who has it, its task and that task's request,
and "Start" or "Open task". The board has three columns: no task yet (with
the agent a task starts with), in work, and has a request, each issue a card
with the buttons of its issue and request. While a preview is open the
sources fold into a rail, and on the board the first column does.

## Health

**Health** is a table of what the editor looks for in each project's own
files: a row for each thing, a column for each project, in parts. Nothing
is guessed and no model reads anything.

- **Tests**: the command that runs the tests and the one that runs lint, by
  what the project's files call them and which file says so; the checks
  every task of the project gets, each with its switch.
- **Pipeline**: the pipeline file and how many jobs it has (for GitLab and
  GitHub, whose jobs the editor reads; jobs a GitLab file includes from
  elsewhere are said, not counted), and the job that runs the lint and the
  one that runs the tests. A job runs something when its name or its
  commands say so; the image it runs in does not count.
- **Secrets**: files in git named as secrets are (`.env`, keys), and the
  `.gitignore`.
- **Dependencies**: the lock file, and known vulnerabilities from npm's
  audit, asked only with "Check now" (it reaches the network; a project
  without a `package-lock.json` is said to have nothing to audit).
- **Code quality**: SonarQube, connected in its row, with what it found in
  each project's place.
- **Site**: the set of checks of each project's site in a few words, opened
  under the row with "Set up" or "Edit".
- **Noticed by agents**: what an agent reported while it worked on another
  task, a row for each.

A place that is missing says so with "Fix" (a task for the agent picked in
"Fix with", told what is missing) and "Ignore". An ignored place says
"Ignored" and has "Show again"; "Show them again" under the table brings
back all. Each project's column and each part say how many things there
are to fix.

Health opens at once on many projects. The core keeps what it read of each
project's files and gives it again while they have not changed: it looks
only at names, times and sizes (the files at the top of the project, what
is added to its own folders there, the workflows of GitHub, the
configuration of CircleCI, and git's index and configuration), never at
what is in them. A project whose files changed, or that was never read, is
read by itself, a few side by side, the ones whose columns are on screen
first; until then its column says "Reading…", or, when the screen showed it
before, keeps what it said. What was written in the last two seconds is
read every time: a second change in the same tick of the file system's
clock would look like none. A test file added deeper in a folder, and not
yet given to git, is seen with the next change of any of these.

## Agents

**Agents** (in the top bar) says what the agents cost, how close they are to
their limits and who is doing what, across all projects. Nothing on it is
estimated: the numbers are what each agent reports with its answers.

- **On top, what waits for a decision.** When an agent says its limit refused
  it, the tasks it was working in are stopped: "Claude hit its limit; 2 tasks
  stopped. It resets at 18:40." "Continue both with Codex" hands them to
  another agent that is installed and not stopped itself, and tells it to go
  on (the new agent is told what was said so far). "Wait" puts the question
  away in this browser; a task stopped later asks again. A task is no longer
  stopped once an agent answers in it again, it is handed to another agent,
  or the window resets. An agent near a limit (it warned, or 80% of a window
  is used) is one line: "Claude has used 84% of this week's Opus limit. It
  resets on Monday at 09:00.", with "Start new tasks with Codex" while new
  tasks start with that agent.
- **What is done by itself when an agent hits its limit** is chosen on its
  card, under "When it hits its limit": "Ask me" (the question above, as
  before), "Switch by itself to Codex" or "Wait for the reset". With
  "Switch", the moment the limit refuses a turn the core hands the task to
  that agent, says so in the task's conversation and asks it to go on where
  the task stopped; an agent that cannot take it (not installed, at its own
  limit, or the task is one of a race) leaves the question to you. With
  "Wait", the core keeps when the limit resets, through a restart too, and
  then asks the same agent to go on; on top it says "“…” waits for the reset.
  It goes on by itself at 18:40.", with a button to hand it to another agent
  now. A message of yours, handing the task over or another rule ends the
  wait. Under the box the card lists what the rule did lately ("Handed “…”
  to Codex", "Went on with “…” after the reset"). The core knows a refusal
  from the note Claude's agent leaves, or from the error a refused turn ends
  with (-32003, "Quota exceeded", with the window that refused); Codex and
  Gemini tell no limits, so their rule never comes into play.
- **A card per agent**: whether it is working, idle or hit its limit; what it
  does now (the task, its project and the step of its plan, the question it
  asks, or its last words; or what its tasks wait for); what it spent today
  and this week; how many of the races it ran in it won; each window of its
  limit as it last told it, with when it resets; and its open tasks with how
  each stands and what this agent spent on it today. Limits are read from
  the note Claude's agent leaves with its answers; an agent that told none
  says so, and a program in a terminal tells neither limits nor cost.
  Agents that are not installed, and free ones with nothing to do, are named
  in one line under the cards, with why.
- **The daily budget** is one line under the cards: how much, whether a new
  task asks first once it is spent, and what is left today. "Cost by task"
  and "Rules given to the agents" open under it; the choice is kept in the
  browser.

## Where it stands

Milestones are listed in PLAN.md under "План разработки по вехам"; the state
in detail is in the same file under "Состояние на 13.11.2026". Built so far:

- **M0, the skeleton.** A task is started from the first screen, the agent's
  answer streams in, tool calls and permission questions are shown and answered.
- **M1, tasks and projects.** Projects, tasks and every event are kept in
  SQLite. A task survives a restart of the core. In a git project each task
  works in its own working copy on its own branch. The rail at the bottom of
  every screen shows every project and the state of each task; projects go
  into folders, and the ones that do not fit fold into one item, never one
  that needs you.
  A task does not need an agent. "No agent: I work by hand" in the agent list
  of the "New task" row opens one with nobody on it: no agent process is
  started and nothing is sent to a model, and what is to be done need not be
  described. It works in the project's folder as it is, with git or without;
  in a git project also on a new branch in a working copy of its own (the
  branch can be named) or in a working copy the project has already (those
  `git worktree list` shows, besides the editor's own). The files, the
  editor, the terminal, Changes and the other views work as in any task. The
  pane at the right says that nobody works on the task and offers to hand it
  to an agent; handed over, it is a task like any other, and the agent
  starts with the first message. Such tasks stand under "By hand" on Home
  and say "by hand" where others say "your turn". Finishing one removes only
  a working copy the editor made: the project's folder and your own working
  copies are never deleted. The same folder opened again is the task that is
  there. In the project's folder, a branch changed in the terminal becomes
  the task's branch the next time its changes are looked at.
- **M2, agents.** The model, the mode and the agent's other settings are in the
  head of the conversation and are remembered. What an agent offered to set
  in its last task, its model and how hard it thinks, also stands on the
  "New task" row of Home beside the agent, so a task starts with it from its
  first message; the mode is never picked ahead of a task. An agent that can load a session
  picks its own up after sleep or a restart; one that cannot is told what was
  said. The head shows how full the context is and what the task has cost.
  A task can have several chats. They stand in a row over the conversation:
  the main chat first (the task's own conversation, as it always was), then
  the others, then "+". "+" adds a chat with the task's agent; the head of a
  chat gives it to any other installed agent that speaks the protocol, and
  its model is its own. Each chat has its own agent process and session and
  its own history, and they work at the same time; the row says what each is
  doing (working, asks you, your turn, asleep). The box, what is typed in
  it, the plan for the turn and the agent's questions are those of the chat
  in front; picked code (Cmd+K), pictures and files that wait over the box
  go with the next message to that chat. A chat only reads until "Let it
  change files" is switched on, which first warns that two agents writing in
  one folder can overwrite each other's work: nothing keeps them apart yet.
  Reading is held as far as the editor can hold it. The agent is told so; its
  session is kept in the mode that reads ("read-only" or "plan" where the
  agent has one, else the mode it opened in) and the mode cannot be picked;
  a permission it asks for to edit, delete or move a file is refused at
  once, and the chat says so; an edit it reports as done without having
  asked is said in the chat and stops its turn. An agent that writes without
  asking and without reporting it, or through a command it runs, is not
  caught: the editor does not carry out an agent's tool calls. Chats are
  kept with the task: they are there after a reload and after a restart of
  the core (an agent that is started again is told what was said in its
  chat), and they leave with the task when it is archived. Closing a chat
  whose agent works asks first; the main chat cannot be closed. Home, the
  team, the race, checkpoints and looking back, the note about what you
  changed by hand and the pause when you type in a file are about the main
  chat only. The agents of the other chats are counted in the task's load
  and in what it costs, and are not given the editor's own tools. Tried with
  the practice agent only.
  Every pane at a side or at the bottom has an edge to drag: the files, the
  conversation, the box a message is typed in (by its top edge), the panel
  with the terminal, the open projects panel, the column of Changes, the
  lists of the Preview and the panels of an issue and a request. An arrow key
  moves an edge the way it points, a double click puts the part back as it
  was, and the sizes are kept in the browser.
  The files and the conversation fold away to leave their room to the code:
  a button in the head of each hides it, and two buttons at the end of the
  bar over the workbench bring them back (they hide too). Cmd+B folds the
  files and Option+Cmd+B the conversation (Ctrl+B and Ctrl+Alt+B on Windows
  and Linux; in a terminal there, Ctrl+B stays the terminal's). A side that
  is folded away loses nothing: the agent goes on working, the tree keeps
  its open folders, a message half typed is still in its box. Which sides
  are folded is kept in the browser with the sizes.
  The conversation is folded the way it is read, as one quiet line down
  its side: each row has a mark there, your messages, the agent's words and
  each kind of step. A turn that was answered since is one line, what was
  asked and the first line of the agent's last word; pressed, it opens on
  the message, the answer, and all the work between as one line ("Worked
  for 1h 6m · 100 steps, 28 messages") that opens in its turn. The latest
  turn shows what the agent says along the way, larger than anything around
  it, with each run of three steps or more as one line ("Ran 8 commands,
  read 3 files") and the plan of the turn as one line that counts its
  steps; while the agent works, the line says what it is at. A long command
  is its first line until it is pressed. Once a step is done, a change says
  how many lines it added and took out of its file ("+9 −1"), counted by the
  core from the change itself, and a command whether it passed or failed,
  with its exit code ("failed · exit 1"); where an agent does not tell that
  for sure (Gemini says a command was done whatever its code), nothing is
  said. What the agent thought is inside the folds. A question that waits for you is never folded, and stands out
  in the colour of your turn. Over the box to type in a word says whose
  turn it is: Your turn, Working, Waiting for you, Asleep. The head is one
  line, the agent, its model and how full its context is; **More** (⋯)
  there holds Look back, **All steps**, which shows everything one under
  another, and a team.
  Answers in Markdown are shown as meant. A file the agent names opens in the
  editor at the line it names, whether it is named in backticks or linked,
  from the task's folder or by its full path; a file outside the task's
  folder says so instead. Your own message stands in the conversation the
  moment it is sent, marked as on its way until the agent has it. A picture
  is attached, pasted or
  dropped into a message and goes to agents that take images; files and
  folders of the project, any file from the computer, long pasted text, the
  problems, what a terminal printed, the changes so far and a commit go along
  too, each in the form the agent takes (see "What goes with a message").
  `@` finds a file, `/` lists the agent's commands. Pictures were checked with
  the real Claude on its cheapest model; everything else that goes with a
  message only with the practice agent. Codex and Gemini have not been started.
- **M3, code.** Files open in an editor (CodeMirror) and are saved with
  Cmd/Ctrl+S. The tree draws what each entry is: a folder open or closed, and
  a file by what is written in it, coloured by its language. Lines are marked
  by who wrote them since the last review, the agent or you; "Keep" accepts
  the agent's lines, "Undo" takes them back and leaves yours. The agent is told what you changed by hand, and its turn stops
  when you start typing in the code. A file opened by one press in the tree is only looked
  at: its name leans in its tab, and the next file looked at takes that tab,
  so going through files leaves one tab and not a row of them. A key typed
  into it, or two presses on its row or on its tab, keep it open.
  The code can be cut into panes, side by side or one over the other, two,
  three, four or more, each with tabs of its own. The button at the end of
  the tabs, "Split to the right" and "Split down" in the menu of a tab, and
  Cmd+\ (with Option: down) cut the pane and show the file in both halves:
  it is one file, so what is typed in one is in the other at once, a save
  saves it for both, and undo takes back its last change whichever pane made
  it; each pane has a caret and a scroll of its own. A tab dragged near an
  edge of a pane lights the half a new pane would take there, and dropped it
  opens in that pane and leaves the one it came from; dropped in the middle
  or on the tabs of another pane it joins them. A file dragged from the tree
  onto the code opens the same way. The line between two panes is dragged to
  give one more room (two presses share it evenly, the arrow keys move it);
  a pane whose last tab is closed is gone. The panes, their tabs and their
  sizes are kept with the tabs and come back with them. Shift+Cmd+T opens
  again the tab that was closed last, then the one before it, as a browser
  does; the menu of a tab has it too. A file of SQLite (told by how the file
  begins, whatever its name) opens like any other file and shows its tables
  and the first 200 rows of the one picked; it is only read there, and
  queries of your own are asked in Preview. A module of Python that the file
  does not import yet is offered by its first letters, marked "Auto-import",
  also right after `@`: taking it writes the name and puts `import` under the
  imports the file has. (The language server offers a module only once some
  open file imports it; the editor lists what is installed in the project's
  environment, the project's own packages and the usual modules of Python
  itself.) A name inside a module is offered the same way, with the module
  it comes from beside it: `StaticFiles`, "Auto-import from
  fastapi.staticfiles". Taking it writes `from fastapi.staticfiles import
  StaticFiles` under the imports, or adds the name to the line that imports
  from that module already, also when that line is a list in brackets over
  several lines. A name several modules have is offered once for each. The
  names of the project's own modules come first, then those of the packages
  the project uses, then what the language server found elsewhere. A name
  the server underlines as not defined has a fix for each module that has
  it, "Import StaticFiles from fastapi.staticfiles", in its popup and under
  Cmd+. (The names come from the core, which reads the modules of the
  packages the project uses as text and never runs them: the packages its
  files import, the ones `requirements*.txt`, `pyproject.toml` or
  `setup.cfg` name, and the ones that were installed by name; and the
  project's own modules. It takes what is defined at the top of a module,
  what `__all__` lists and what is imported to be passed on, so a name comes
  from the package you use and not from the one that defines it; names and
  modules that begin with an underscore are left out. The list is made in
  the background, at most 600 files and 12 MB of a package, and made again
  when a package is installed or a file of the project is written, with no
  restart.) The names in the tree have the
  colour of what git says of them since the last commit, with a letter for
  who does not tell colours apart: N for a new file, M for a changed one, !
  for one a merge left in conflict; a folder has the colour of what it
  holds. The panel with the terminals, what the project runs and its
  problems stands under every view of the task, not only under the code: it
  is one panel, so a terminal shows under Changes what it showed under the
  code. The
  "Changed" list shows the changed files as one list with their whole paths
  or, by the switch in its head, as a tree of their folders, which fold; a
  folder that holds one folder and nothing else stands on one row with it.
  Its rows have the colours and letters of git that the tree of all files has.
  Over the tree of all files a short list says what the task changed: every
  file its branch changed since it left the branch it started from,
  committed or not, each with its folder and "+N −M" (or new, or deleted),
  a ring on what is not committed yet, the lines of all of them together,
  and "Open Changes"; a press opens the file. A task with no branch to
  compare with lists what is not committed, under "Not committed". The
  switch "Touched · Open · Both" turns it into the files kept open in the
  editor (a press shows the tab, each can be closed from the list; a file
  only looked at is left out, so the tree does not move between the two
  presses that open a file) or both, each row marked "touched", "open" or
  "both". The choice, and whether the list is folded, stay after a reload.
  Files and folders are made, renamed and
  deleted from the tree; a deleted one can be put back. A new file or folder
  goes where it was asked for: the row of a folder has a button for each,
  and the two buttons at the head of the tree make theirs next to what is
  picked (in the folder pressed last, beside the open file, in the top
  folder after a press on the empty ground). While the name of a new file
  is typed, the rest of it is suggested in grey after the letters: the
  ending the files of the folder have, and from the third letter the rest of
  a name that other folders of the project use. Only Tab takes the suggestion:
  it goes into the box, where the name can be typed on. Enter makes the file
  under the name as it was typed, so a name without an ending stays without
  one in a folder of `.py` files; a typed dot ends the suggesting, and Escape hides
  it. Enter or F2 on a row of the tree names it anew, and Space opens
  it. A new file starts as its place says: a Java or Kotlin file with its
  `package` line and, where the file is named like a class, with that class.
  The package is read off the files next to it, then off those of the
  folders above, then off the layout (`src/main/java/…`); where it cannot be
  told, the line is left out. A new folder inside a package of Python (a
  folder with an `__init__.py`) is offered "With __init__.py", ticked. The
  tree is as it was left: the folders that were open are open again when
  the task is come back to, from another page, after a reload and after the
  app was closed. A file or a folder is moved by
  dragging it onto a folder, onto a file in that folder, or onto the empty
  ground for the top folder: where it would land is marked, a closed folder
  opens when something is held over it, Escape gives the drag up, and what
  cannot be (a folder into itself, a move to where it already is) is simply
  not offered. From the keyboard, Cmd/Ctrl+X on a row cuts it and Cmd/Ctrl+V
  on another row pastes it there. A move is a rename to the core: open tabs,
  the marks of who wrote what and the note to the agent follow, and a name
  that is taken says so. Dragging is done with pointer events, not the
  browser's own drag and drop, which the desktop app's window keeps for
  itself; dropping files from the system's file manager into the tree is not
  there. The tree follows the
  disk: what a command in the terminal, an agent or another program makes,
  renames or removes in the task's folder shows within about a second, in the
  top folder and in every folder that is open, and nothing that was open
  folds; "Changed" counts it, and an open file that was written elsewhere is
  read again. The core watches the folder of a task while a window shows it
  (one watch for the whole tree on macOS and Windows; on Linux one for each
  folder, leaving out `node_modules`, a Python environment, a cache marked
  `CACHEDIR.TAG` and what `.gitignore` names, unless such a folder is open in
  the tree). An install that writes thousands of files is told in a few
  batches a second at most, and what git ignores never sets off a look at who
  wrote what. In a folder without git a file made outside the editor shows
  in the tree but is not counted as changed: there is nothing to tell a
  source file from a dependency by. A real terminal runs in
  the task's folder. Programs in it are told it shows colour (`TERM`,
  `COLORTERM`, and `CLICOLOR`, which is what makes `ls` on macOS colour its
  output; `NO_COLOR` or a `CLICOLOR` of your own is left as it is), and on
  macOS, where an app opened from the Dock has no language set, they get
  `LANG=C.UTF-8` so names in any script are shown as written. No text is
  left unreadable on its ground: a colour that falls short of a contrast of
  4.5 against what is behind it (black on the dark theme, white on a
  coloured banner) is shifted until it reaches it. A line that was typed
  and entered at the shell's prompt is marked with a bar and a faint band,
  so a session reads as commands and what each printed; lines typed into a
  program that runs in the shell are not marked, and Windows, where the
  editor cannot tell the two apart, has no marks. Cmd/Ctrl+K searches tasks, files, conversations, commits,
  the open issues of every project's tracker, commands and the text of the
  code; with code selected it attaches that code to your next message. What
  it finds is grouped by kind, each group with how many it holds ("Show 7
  more in Commands" lists the rest), and the field says how many were found
  in how many projects. Tab and Shift+Tab go through the filters. The picked
  result is shown larger beside the list: a file at the lines around what was
  found, with who changed it and has not reviewed it yet; a commit with the
  files it changed; a task with what its agent said last and its files that
  wait for review; a thing said, whole; an issue with what it says, its
  labels and "Open in GitHub". Enter opens it ("Open in Code", "Show in
  Changes", "Show in Issues", which opens the issue at the right of Issues),
  Cmd/Ctrl+Enter goes to the task it belongs to, and "Copy path" or "Copy
  id" copy it. Looking at a file there credits nobody with its lines, as
  opening it would. Issues are listed when the search opens and are good for
  two minutes, or taken from the Issues screen when it read them later; a
  window narrower than 900 px shows the list alone.
  Shift+Cmd+F (Ctrl+Shift+F on Windows and Linux) is find in the whole
  project, as in other editors. Pressed anywhere in a task (in the code, in
  a terminal, in the message box, in another view) it shows the search
  beside the code, in place of the tree: a third choice next to "All" and
  "Changed". The caret is in the box with what is there selected, and a
  selection on one line of the code is what is looked for. The search runs
  as you type; three switches read the text with its letter case, as whole
  words, or as a regular expression (one that cannot be read says why, next
  to the box), and under "Files" two boxes name the files to read and the
  ones to leave out, as globs with commas between: `src/**, *.ts`. A bare
  name is any folder or file of that name; `./src` is the one at the top.
  The same files are read as by Cmd/Ctrl+K: what git ignores, what is not
  text and files over a megabyte are left out. A match never runs over a
  line break. What was found is listed file by file, one row for each match,
  with the match marked and a long line cut around it; a file folds its rows
  away. A click or Enter opens the file with the match selected; the arrows
  go through the rows, Delete leaves a row out of the list, Escape goes back
  to the code. The first 2000 matches are listed, and the panel says when
  there are more. The search reads the disk: when open files have edits that
  are not saved it says so and offers to save them, and when files change on
  disk the list follows. All of it is kept per task, through other files,
  views and tasks, until the window is closed or reloaded.
  "Replace" in the panel shows a second box. One match, all matches of a
  file, or all in the list are replaced; a replace that would write more
  than one file asks first ("Replace 14 matches in 3 files?"). With an
  expression, `$1` in the replacement is what the first group caught (`$0`
  or `$&` the whole match, `${name}` a named group, `$$` a dollar sign) and
  `\n` a line break. Each file is written once and keeps its line endings.
  A file that changed since the search, or is open with edits that are not
  saved, is left as it is and the panel says which and why. The new lines
  count as yours, like a save from the editor: a checkpoint is taken first,
  open editors show the new text, and the agent is told with your next
  message.
  What is typed and not saved outlives the window. A moment after typing
  stops, and every two seconds at the latest while it goes on, the editor
  hands the text of each file with unsaved edits to the core, which keeps it
  in its data folder under `unsaved/`: never in the project, never in git.
  A copy is at most 16 MB, and the copies of one project 64 MB together;
  what does not fit, or cannot be written, is said in red in the line under
  the code. Closing the window or quitting the app waits first, a second and
  a half at most, for the window to hand over the rest; a crash or a killed
  process loses no more than the last two seconds of typing. The next time
  the task is opened it is as it was left: the same tabs in the same order,
  the same tab in front, each file's unsaved text marked "Not saved" (its
  lines marked as yours), the caret, the scroll, and the tab of the panel
  under the code. A file that changed on disk meanwhile asks whose version
  to keep, as it does while the editor is open, and nothing is written over
  until it is answered; a file that is gone shows the text with "Save it
  again" (the folders it was in are made again) and "Discard it". A save
  throws the copy away, and so does "Discard unsaved edits" in the menu of a
  tab. Leaving a task writes no file either: only Cmd+S, closing the tab, a
  message to the agent, a rename, and the views that read the disk (Changes,
  Plan, Map) save. What was typed is kept as that copy and is there again,
  not saved, when the task is come back to. The steps of undo are kept with
  the copy (2 MB a file at most; past that the text alone is kept), so after
  coming back, after a reload and after a crash Cmd+Z goes back through what
  was typed, one step at a time, and Cmd+Shift+Z forward again; undone down
  to what is on disk, the file is not unsaved any more and its copy goes.
  The copies of an archived task are kept for 30 days, like a deleted
  file, then thrown away. The window of the app opens where it was left, on
  the same task and view, unless that task was archived meanwhile; in a
  browser the address does that by itself.
- **M4, git.** The Changes view, in three parts along the path of a change,
  picked at the head of its column, each with how much it holds. "Not
  committed": first a card of the commit ("3 files are not committed" with
  what they add and take away, the message, which the agent can be asked to
  write, what happens after the commit, each choice saying where it leads,
  such as "goes into PR #128", the button and "add to the last commit"); then
  the files grouped by who changed them, as the marks of who wrote each line
  say: the task's agent, the agent and you, "You, by hand", and "Not marked"
  for files no mark covers. Each file has its tick for the commit, its name
  with its folder under it, its counts, how many changes it has and Revert,
  which shows on the row under the pointer, in focus or on show; single
  changes are ticked in the diff. The files show as a list or as a tree of
  folders under each group, where a folder folds, says how many of its files
  changed and ticks or unticks everything under it (the choice is kept).
  Under them: "No other task changes these lines", or a card for each place
  another open task changes too. "Committed": a card that
  says how many commits wait for a push and where they go ("It is not on
  origin yet. A push adds it to PR #128."), with "Push", "Push, then open PR
  #128" (or "Push and open a pull request" before there is one) and where
  pushes go, with "Change"; under it the whole branch newest first, what
  waits with an open mark and Undo on the newest, what is pushed with a tick,
  each commit with its hash, author, time and how many files it changed, and
  a press on one shows that commit; then "What it changes", as a list or as
  a tree of folders that fold and say how many of their files changed (the
  choice is kept). The third is called "Pushed" until there is a request and
  by the request's name after ("PR #128", "MR !48"): the request and what
  stands before its merge, the pipeline, and the pushed commits with Revert
  (what was written under the request is in its panel, behind "Details"). The middle shows what the part on show
  changes. The view opens on the first part that holds something and follows
  a change: a commit of everything leads to the commits, a push to the
  request; a change made meanwhile is only counted on its part. "Since last
  visit" stands apart from the three. Updating from the base branch is in
  every part. A pull
  or merge request is opened from there with its review comments, which go to
  the agent or get a reply; "Merge now" merges it, deletes the branch and the
  working copy and archives the task, and "Merge by itself" does that once the
  checks are green. Under the request stands the pipeline of the branch
  (GitLab's, or the runs of GitHub Actions for the newest commit): a bar of
  how its jobs stand, then what failed, runs or waits, listed by how it
  stands with its stage named, and what went well as one line that opens
  stage by stage.
  A failed job is run again with one press; starting a job that waits,
  stopping, running everything again and starting a new pipeline take two. A
  checkpoint is taken before every message and every edit by hand: "Look back"
  lays them out on a line over the code and the conversation, each with what
  changed after it and by whom; ← and → move along it. The chosen point shows
  the files that differ and one file then beside now (or beside the point
  before), the conversation cut at that point, and "Go back to this point",
  which keeps your own lines if you want and can be undone. Coming
  back to a task says where you stopped and what happened since. Two open
  tasks that change the same lines are shown to each other.
  In a folder without git the Changes view offers **Start git here**: it says
  what it will run (`git init`, on the branch your git is set to, `main` when
  nothing is set) and offers a `.gitignore` made from what is in the folder
  and does not belong in a commit (a Python environment, `node_modules`,
  `__pycache__`, `.env` files, caches marked `CACHEDIR.TAG`), each line with
  a tick. A `.gitignore` that is there is never touched, and no commit is
  made: every file shows as not committed and the first commit is yours.
  Every task that works in the folder has git from then on, without a
  restart; `git init` typed in a terminal is noticed the same way. Until the
  first commit nothing is marked as somebody's change and nothing can be
  reverted. A folder inside another repository is refused, with the folder
  that holds it named. Once there is a commit, new tasks of the project get
  working copies on branches of their own, as in any git project; the task
  that started git stays in the folder, on the folder's branch.
  Where a push finds no remote, **Connect a remote repository** takes an
  address (`https://…`, `ssh://…`, `git@host:owner/name.git`), checks its
  shape, asks it with `git ls-remote` (no prompt of any kind, 20 seconds at
  most) and says what it found: empty, with commits and what a push would
  run into, not reachable, or asking for a sign-in the editor cannot give;
  the last two can be connected all the same. An address with a password or
  a token in it is refused, so no secret lands in `.git/config`. The address
  is added as `origin`, and one that is there is changed only after asking
  twice. With `gh` signed in, a repository can be made on GitHub from the
  same form, private unless you choose otherwise. Nothing is pushed by any
  of it: the push stays where it was.
- **M5, checks and running.** The Checks view runs the project's own lint,
  tests and build, reads the places they name and stands in the way of a merge
  when one fails. A run of tests says how many failed of how many ran ("2 of
  148 failed"), from the runner's own summary line (Vitest, Jest, pytest,
  cargo test); a run with no such line, or one whose start was cut off, has
  no count. A file a failed test covers says how many lines the task added to
  it and took out ("+9 −1"), as git counts them. Problems lists them. One test is run from its mark in the
  code, and failing tests are listed (see "Tests from the code" below).
  Language servers give completions
  that bring their imports along, problems with the fixes known for them, "go
  to definition" and formatting on save. The Run tab starts dev
  scripts from `package.json` and services from a compose file, each task in a
  compose project of its own, with taken ports moved to free ones. Launch
  profiles say what starts together; a task has its own values over the
  project's `.env`, with secrets masked; missing packages are installed first;
  a database keeps its data in a volume of the task and can be reset; what
  other tasks run is listed with its memory and can be stopped; Shell opens a
  terminal inside a running container.
- **M6, together.** A team: a planner, a builder and a reviewer take one task
  in turn, then the checks run. A race: the same task goes to two or more
  agents, each in a working copy of its own, and one result is kept. Its
  Compare view has four tabs. **Results** is a table with a column for each
  result: checks, tests, lines changed, new dependencies (read from
  `package.json`, `composer.json`, `Cargo.toml`, `pyproject.toml`, `go.mod`
  and `requirements*.txt`), time, cost as the agent reported it, what other
  agents said when asked to review it, and what it says; the best in each row
  is marked. Each result can be taken, fixed by hand (taken, and its task
  handed to you: no agent works on it until you hand it to one), archived (its
  copy stays and **Bring it back** returns it) or removed for good. **Ask an
  agent to pick the best ▾** sends every change that is not archived to one
  agent of the race; its pick and its reasons, for and against, come back on a
  card with **Take its pick** and **Not this one**. **Files** lists every file
  any result changed, as a tree or a list, with what each did to it. **By
  file** lays one file of every result along the lines of the base, or sets
  the kept one against all the others at once (or one of them) in parts: a
  part can be taken from any of them, and where two change the same lines
  each their own way, from one of the two. Parts and whole files taken go
  into a mix, and **Take this mix** writes it into the kept copy before the
  others are removed. **By agent** shows one result's whole change
  with marks where the others changed the same lines. The Plan
  view: the work as blocks the agent keeps to, joined by dragging, each
  built block keeping the very lines it was built in and the test that
  proves it. A block shows its number, its name and a mark of how it
  stands; pointing at it says who built it, where, how and what proves it,
  and **Show indicators** hides even the marks. Blocks are picked with
  Shift-click, a lasso or along the arrows (**Sequence**), given to an agent
  (building one hands the task to that agent first), marked **Done by me**,
  raced (**Race agents on the chart**, the app's own race), and matched with
  the code: the core proposes where each block is by rules it says in
  words, and the user says yes, picks another place or says it is not
  written yet. **Engineering** adds classes, interfaces, components, loops
  and systems outside, joined by eight kinds of link; Simple draws the flow
  alone, as before. Rules of a project are told to
  every agent, and rewriting an agent's line offers to make a rule of it. The
  core is a tool server for its agents: they see the other tasks, leave notes
  for the next agent and report what they noticed.
- **M7, Preview and Map.** Preview shows the running app at several widths at
  once, in light and dark, lets you pick an element or draw on the page, and
  sends that to the agent in words. A screenshot of each width goes into the
  message (it needs Chrome, Chromium or Edge on this computer). The tools of
  the page stand in a rail down the left: Pick, Draw, Requests, SEO, Speed
  and Screenshot, each with the number it knows (requests that failed,
  findings of SEO, numbers of Speed that are not good). Requests, SEO and
  Speed open their panel under the frames, one at a time. The widths open
  under one button in the bar ("320 · 768"), beside the address and the
  theme for all. The page,
  the iOS simulator and the Android emulator are one tab, "App": each is
  turned on by itself and what is on stands side by side, the page at its
  widths and each device in a column of its own, to compare them. Each of
  the two devices lists the devices,
  starts one that is off, opens the app there and shows its screen as a
  picture taken again every second. A press on the picture is a tap and a
  drag is a swipe; under it are the device's buttons, a field that types on
  it, and Light and Dark. A device the editor started is shut down when the
  tab is left; one that ran already is left alone. They need Xcode and the
  Android tools (`adb`, and `emulator` to start one that is off); tapping a
  simulator also needs `idb`, and without it stays in the Simulator window.
  An app of its own, one that is built and installed and has no address, is
  shown the same way. Switch a device to **A built app** and it lists what
  the task built for it, the newest first: an `.app` built for the
  simulator, found in the folder of the task or among what Xcode built from
  it (its DerivedData), or an `.apk` where Gradle puts what it builds. The
  device you pick gets the build installed and the app started, and Reload
  installs it again. Nothing is built from here; a build made for a phone
  itself is not offered to a simulator; the app stays installed when the
  tab is left. An `.apk` is started by the name Gradle notes beside it
  (`output-metadata.json`); one without that note is installed and left for
  you to open. A build that lies elsewhere can be named by its path.
  Map shows the files the task changed and the code around them in four
  tabs. Modules puts each folder in a box with its files, what each defines
  and the lines git counts as added and taken out; Dependencies shows who
  imports the centred file, with what they take from it and on which line,
  and what it needs, two steps out; Calls shows who calls the centred
  function, with the lines of code around each call, and what it calls; Flow
  draws the path of one action the agent describes, with a column for each
  file its steps name and the steps of the main path numbered. The same marks
  stand everywhere: changed in this task; a test that failed in the task's
  checks names a line here (its runner's stack is read, and a file whose tests
  fail is marked too); lines you wrote that are not committed yet (git's
  working tree, and the review marks for who wrote them); another project or
  a package; the number of a stop on the path of the flow. A step is checked
  against the code: the definition its line is in, the tests that fail there,
  whether its file was written after the flow was drawn, and whether it is a
  file of another open project, which is shown but not opened. Picking a box
  shows what it is with buttons to open it at its line, centre the map on it
  (any function, changed or not), show who calls it, open the failing tests,
  and ask an agent to explain or fix it; the ▾ asks another agent in a new
  chat. A call over HTTP to another project is not drawn: the map cannot tie
  it to that project's route exactly.
- **M8, the sections.** Issues from GitHub, GitLab, a Linear team or a project of Jira; "Start"
  turns one into a task, and in the task the key of its issue opens the
  issue at the side of the editor. An issue that has a request open in the
  project's repository already (attached to it in Linear or Jira, or joined to it on
  GitHub or GitLab) is asked about first: the task goes on with that request,
  on its branch, or starts on a new branch. A task that is on a branch of its
  own shows that request in its row and in its Changes, to read and to go
  over to when nothing would be lost by it; a task with no request anywhere
  has "Create MR" in its row. The lists are searched by name, key, state, label
  and who has the issue, and put in the tracker's order, by the last change,
  by name, by key or by state. Agents: who is doing what, cost by agent and by task,
  limits, a daily budget, handing a task to another agent. Automations: clean
  up after a merge, run checks, start a task every day or every weekday at a
  time or on a new issue with a label; the rules are listed on the left (built
  in, then yours, each with its switch) and the one that is open is on the
  right as three steps, When, Only if and Do, read back as one sentence at the
  foot, with Run now for one that goes by the clock, when it runs next, and
  what it did: each run of the last week (and the ten before) with how it went
  and the tasks it started. Health: what each project is missing, read from
  its files, as a table with a row for each thing the editor looks for and a
  column for each project (see "Health" below). Settings: the agents and their
  commands, an agent of your own, the one a new task starts with, keeping the
  computer awake while an agent works. Notifications for a question, the end of a turn, failed checks and a
  request that became ready to merge, told once and only while no window of
  the editor is in front.
- **M9, the desktop app.** The core and the interface in one app (Tauri 2) for
  macOS, Windows and Linux: a folder dialog for "Another folder", links that
  open in the system's browser, a window that remembers its size and place, a
  menu, one running copy at a time. Not signed, no auto-update.

A conversation begun in Claude Code, Codex or Gemini CLI can be gone on with
here: "Bring in a conversation" at the head of the home screen opens a dialog
of the conversations those agents keep on this computer, read from their own
files (`~/.claude/projects`, `~/.codex/sessions`, `~/.gemini/tmp`), which are
never changed. On the left they are grouped by the project whose folder they
worked in, each with its agent's mark, when, and its branch, or "Already the
task …" for one that is a task here; a search finds them by their first words,
branch or folder. Folders that are no project yet are listed apart under
"Other folders", with "Add as a project". On the right is the one picked: its
agent and model, when, turns, tool calls and branch; "What it changed", the
files it changed that are still not committed in its folder, with their
lines; and "Where it stopped", its last two turns with its edits and commands
and how they ended ("Show all N turns" for the rest). The foot says what
bringing it in does: "Go on with it here" makes a sleeping task of it, with its
words and tool calls, in the folder it worked in, and the next message wakes
the same agent with its own session (the adapters of all three load an
earlier session). When its folder is gone, or its agent is not set up here,
the foot says that the agent starts anew with the conversation as its context.
An agent whose files cannot be read says so in one line.

The editor is dark, as it was designed, and has a light theme: Settings, "The
editor", Theme: Dark, Light, or "As the computer", which follows the system and
changes with it. The code, the terminal and the marks of files change with
everything else. The choice is kept in the browser, so the app and each
browser have their own.

Typing in the editor:

- **Suggestions.** Tab takes the suggestion picked in the list; Enter starts a
  new line even while the list is open. Settings, "The editor", "Accept a
  suggestion with" makes it Enter, or either key. A suggestion of a language
  server that names something not imported yet writes the import with it:
  type `HTTPExc` in a Python file that imports `fastapi`, take
  `HTTPException`, and the first line becomes
  `from fastapi import FastAPI, HTTPException`. The list, and every other
  popup of the editor, is drawn over whatever is next to the code, or opens
  upwards near the bottom of the window: the editor's frame cuts none of it off.
- **Quick fixes.** The popup of an underlined problem lists the fixes its
  language server knows, as buttons. From the keyboard, ⌘. (Ctrl+. elsewhere)
  opens them for the problem at the caret: the arrows move, Enter applies,
  Escape closes. A fix changes the open file only. One that would change
  other files too is listed with the reason it cannot be applied here. Which
  fixes there are is the server's business: the TypeScript server has "Add
  import"; Pyright has none for a name that is not defined, and brings imports
  with its suggestions instead, for modules the file or the project already
  uses.
- **The Python of a project.** The language server of a Python file (Pyright,
  or `pylsp`) works with the project's own environment, so a package installed
  only there is not "could not be resolved". The environment is the one the
  project names for Pyright (`venv`, with `venvPath`, in `pyrightconfig.json`
  or in `[tool.pyright]` of `pyproject.toml`), else `.venv`, else `venv`: a
  folder with `pyvenv.cfg` and its interpreter. It is looked for in the task's
  folder and then in the project's, since a task's own copy of a git project
  has no environment (it is kept out of git). Pyright is given the interpreter
  as `python.pythonPath`; both servers start with the environment's programs
  first on PATH and `VIRTUAL_ENV` set. Next to the file it says which:
  "Language server on · venv", and the note's tooltip names the interpreter,
  its version and who chose it. Without an environment it says "Python on
  PATH", the one the server then takes. An environment made or taken away, or
  packages installed in it, while the file is open, is used within a few
  seconds: the server starts again with it ("Language server starting
  again"), and nothing needs pressing.
- **Tests from the code.** In a file of tests every test has a mark on its
  first line, between the line's number and the code. Before a run it is a
  triangle: a press runs that one test. While the test runs the mark is a
  turning ring; after, it is the verdict (a tick, a cross, a dash for a
  skipped one), and a press runs the test again. The mark of a group (a class
  `Test…` of Python, a `describe`, a `mod` of Rust) runs what is in it.
  ⌘⇧↩ (Ctrl+Shift+Enter elsewhere) runs the test the caret is in; the columns
  left of the code are not read by screen readers, so the line of a test says
  how it stands. What was typed and not saved is saved first, since the runner
  reads the files. A file shown in two panes has its marks in both.
  The panel under the views has a tab "Tests", whose name carries the number
  of failing tests: the tests that were run, failed ones first, each with what
  went wrong and the place (a press opens the file there); "Run all tests",
  "Run the tests of" the file in front, "Run the failed ones", "Stop"; and
  what the runner printed. A failed test is also in Problems, under the name
  of its runner, at the line of the failing assertion when the runner tells
  it, until the test passes or its file is gone. In the tree of files a file
  with a failing test, and each folder above it, has a small cross in a ring
  beside what git says of it, with its meaning for screen readers. A verdict
  from before the last change (to the file of the test, or to any file that
  is not a file of tests) is not dropped: it says "before the last change",
  and its ring is broken.
  Tests are found in the text of the file, by the rules of each runner and
  without asking it: for pytest `def test…` and `async def test…` of a file
  named `test_*.py` or `*_test.py`, methods of a class `Test…` and of a
  `TestCase`; for vitest and jest `describe`, `it` and `test` with a name
  written as a text, in `*.test.*`, `*.spec.*` and under `__tests__`; for
  Rust a `fn` under `#[test]` or an attribute that ends in `test`; for Go
  `func TestXxx(t *testing.T)` in `*_test.go`. Tests made while running (in a
  loop, from a name put together) get no mark; the cases of `parametrize`
  and `.each` count as the one test they are written as. The runner is told
  from the project's files, for the folder the file is in: pytest
  (`pytest.ini`, `pyproject.toml`, `requirements*.txt`, or just files named
  its way), vitest or jest (`package.json`), `Cargo.toml`, `go.mod`. It is
  asked in its own words (`pytest file::Class::name`, `vitest run file -t`,
  `jest --runTestsByPath file -t`, `cargo test -- name --exact`, `go test
  -run`), and how each test went is read from pytest's JUnit file, from the
  JSON of vitest and jest, and for cargo and go from the lines they print.
  pytest runs with the Python of the project's environment, found as for the
  language server; the other runners are started in a login shell, as checks
  are, and vitest and jest are the ones in the project's `node_modules`. The
  verdicts are kept while the core runs and are not sent to the agent. Not
  there: a message drawn in the code at the failing line, tests inside tests
  of Go (`t.Run`), doc-tests of Rust, coverage, debugging a test, and
  verdicts after the core is started again.
  The Checks view finds "Unit tests pass" (`pytest`) for a project of Python
  without `pyproject.toml` too, by the same signs, and a check of a project
  that has an environment is run with the environment's programs first, as
  after `activate`.
- **Folding.** The arrow between a line's number and the code folds a function,
  a block, an object or a list into its first line; a press on "⋯ 12 lines"
  or on the arrow opens it again. The keys are ⌘⌥[ and ⌘⌥] (Ctrl+Shift+[ and
  ] elsewhere), and Ctrl+Alt+[ and ] for everything at once. A language the
  editor only colours (shell, TOML, Ruby and the like) and plain text fold by
  indentation. Each open file keeps its folds until its tab is closed.
  Folded lines open by themselves when the caret is put among them, as a
  search inside the file or a jump to a definition does, and when a
  suggestion or a fix writes among them. A problem a language server found in
  folded lines is underlined on the line they are folded into.
- **Folding the imports.** The imports at the head of a file fold as one
  block, from the arrow at the first of them: `import datetime` and "⋯ 6
  lines". The block is every import in a row, with the empty lines and
  comments in between. What stands before them and is no import is passed
  over and stays in sight: the line that names the program, the text that
  describes a Python module, `from __future__`, `"use strict"`, `package`,
  the guard of a C header. One import alone does not fold, and an import
  further down, inside a function or under a condition, is no part of the
  block. Python, JavaScript and TypeScript (`import`, `import type`, a
  leading `require`), Java, Kotlin, Go, Rust (`use`, `extern crate`), Swift,
  C and C++ (`#include`); the imports are told by how their lines begin, so
  it works before the language of the file is loaded and where the editor has
  no grammar. Settings, "The editor", "Fold imports when a file opens" (off
  out of the box) opens every file with the block folded. Not there: the
  imports inside `<script>` of a Vue or Svelte file, and `use` of PHP.
- **Pinned lines.** Scrolled down a long function, its first line stays
  pinned above the code, and with it the first lines of what it is inside of
  and of what is open in it: the class, the function or method, the `if`,
  `for`, `with` or `try`, outermost first. They look like the code they are:
  the same colours, the same indentation, their own line numbers, with a thin
  line and a shadow under them. A line that is longer than the editor is wide
  is cut, never wrapped. A press on a pinned line goes to that line. A block
  that ends gives its pinned line a push out of the top instead of making it
  vanish. Five lines at most out of the box; where code is nested deeper, the
  innermost stay. The blocks are the stretches that fold: from the grammar of
  the language where the editor has one, by indentation where it only colours
  the file; no language server is asked. A signature written over several
  lines is pinned by its first line. A folded block is one line already and
  is not pinned. What the editor scrolls to (a match of the search inside the
  file, a definition, the caret moved by the keys) lands under the pinned
  lines, not behind them. Every pane has pinned lines of its own. A screen
  reader is given the lines once, in the code. Settings, "The editor", "Pin
  the lines the code on screen belongs to": a switch, and how many lines at
  most (1 to 10); open files follow at once. Not there: the column of who
  wrote a line and the marks of tests are empty beside a pinned line, the
  headings of a Markdown file are not pinned, and a block whose first line
  the editor has not read yet (a jump far into a very long file) is pinned a
  moment later.
- **Indentation.** Settings, "The editor": how wide and with what (spaces or
  tabs) all files are indented, and rules for the file endings they name, which
  are added, changed and removed there. Out of the box: four spaces; two for
  js, jsx, ts, tsx, mjs, cjs, json, html, css, scss, vue, svelte, yaml, yml and
  md; tabs for go and Makefile. This is what a new or empty file gets. A file
  that is indented another way already keeps its own indentation, so no file
  is ever indented two ways, and the status line under the code says which
  one is in use and why. A change in Settings reaches the open files at once.
- **How deep code is.** Thin lines run down the code, one for every step a
  line is indented by, so it is seen where a function, a block or an object of
  JSON begins and ends. An empty line takes its depth from the lines around
  it, so the lines run on through the gaps inside a block; where a bracket
  ends a block the empty line before it is still inside, and in Python and
  YAML the block ends with its last line of text. A step is as wide as the
  file is indented.
- **The longest line.** A thin line stands in the editor after 100
  characters, so it is seen at a glance when a line of code gets longer.
  Settings, "The editor", "Longest line, in characters": any number from 20 to
  400 moves it, an empty field takes it away, and the open files follow at
  once. It only shows: nothing is wrapped, cut or refused because of it. The
  editor wraps lines, so where it is narrower than that many characters the
  lines turn before they reach the line and it is not drawn.
- **Whole blocks among the suggestions.** `try` with what catches an error,
  with what runs at the end, and with both are suggested as whole blocks, in
  Python, JavaScript and TypeScript, Java, PHP and C++. A block is found by
  the first letters of its words ("tryca", "trfin", "trcfin"), is written
  out with the indentation of the file, and Tab goes from one of its gaps to
  the next.
- **Abbreviations.** A few letters are taken for a whole piece of code. In an
  HTML file `!` is the skeleton of a page, with the caret on the title and
  Tab going on to the body; `div.card>h2+p` is tags inside and beside one
  another, `ul>li*3` a list of three, `a[href]` and `input:email` tags with
  their attributes, `lorem10` ten words of filler text. In a block of a
  style sheet (CSS, SCSS, Less, and `<style>` in a page) `m10` is
  `margin: 10px;` and `df` is `display: flex;`. These are Emmet's
  abbreviations, expanded by the Emmet library, which is fetched when the
  first one is typed (72 kB, 26 kB as it is sent). They also work in the
  text between the tags of JSX and TSX, where `class` is written
  `className`, and in the template of a Vue or Svelte file. A statement has
  its letters too, typed on a line of its own: in Python `def`, `class`,
  `ifmain`, `for`, `with`, `async def` (or `adef`); in JavaScript and
  TypeScript `fn`, `afn`, `imp`, `clg`, `forof` (or `for of`) and `switch`.
  Nothing expands by itself: what was typed stays as typed, and the
  abbreviation is the first row of the list of suggestions, with what it
  becomes in the row and the whole of it beside the list. It is taken with
  the key that takes any suggestion (Tab, or Enter if Settings say so),
  before what a language server suggests for the same letters; Escape hides
  it. It is offered only where it can be meant: tags at the start of a line
  or right after a tag, and only for names that are tags (so `index.html` in
  a sentence is left alone); properties where a property can stand; never in
  Markdown, in a text in quotes or in a comment. Settings, "The editor",
  "Offer abbreviations" turns them off, and with them everything in the four
  points below.
- **Abbreviations of your own.** Settings, "The editor", "Your own
  abbreviations": a few letters, the code they stand for, and the language
  it is offered in, or every language. They are kept by the core for every
  project, and are added, changed and removed there. The code is written the
  way VS Code writes a snippet: `${1:name}` is a gap with a word in it, `$1`
  a gap without one (the same number in two places is one gap, written in
  both at once), `${1|one,two|}` a gap that starts with the first of its
  choices, `$0` where the caret ends up; Tab goes from gap to gap, and
  without a `$0` the caret ends after the snippet. The field takes no Tab,
  so the code is indented with spaces, and each step of yours becomes a step
  of the file it is taken in. Yours are offered as the editor's own are (the
  first row of the list, taken with the key that takes any suggestion, never
  by themselves, before what a language server suggests), where their
  letters stand as a word of their own: not in the tail of a longer name,
  not after a dot. One with the letters of a statement of the editor (`def`,
  `clg`) takes its place. A snippet for one language is offered in files of
  that language (TypeScript also in TSX, JavaScript in JSX); one for every
  language is offered wherever code is written, and not in Markdown or plain
  text, where one that names Markdown is. Nothing is offered in a text in
  quotes, in a comment or inside a tag.
- **Snippets of a project.** A team shares its snippets as files in the
  project: `.vscode/*.code-snippets`, which is where VS Code keeps them and
  is read as it is, and `.agent-editor/*.code-snippets`, the editor's own
  folder for files of the same form (there was no folder of the editor in a
  project before this; this is the first use of it). Such a file is JSON as
  people write it, with comments and a comma after the last entry: each
  entry has a name, `prefix` (what is typed, one or several), `body` (one
  piece or a list of lines), and may have `scope` (languages by the names VS
  Code gives them, parted by commas; left out, every language) and
  `description`, which is shown beside the list. The files are read when a
  task opens and again whenever one of them is saved, made, renamed or
  removed, in the editor or outside it. A broken file does not take the rest
  along: where a file is no JSON, the line under the code names the file,
  with the line and the column when the pointer rests on the words, and a
  press opens it; an entry that is no snippet is named the same way and left
  out, and the entries around it are offered. Of the words VS Code fills in,
  these are filled in: `TM_FILENAME`, `TM_FILENAME_BASE`,
  `RELATIVE_FILEPATH`, the `CURRENT_…` words for the date and the time
  (`CURRENT_YEAR`, `CURRENT_YEAR_SHORT`, `CURRENT_MONTH`,
  `CURRENT_MONTH_NAME`, `CURRENT_MONTH_NAME_SHORT`, `CURRENT_DATE`,
  `CURRENT_DAY_NAME`, `CURRENT_DAY_NAME_SHORT`, `CURRENT_HOUR`,
  `CURRENT_MINUTE`, `CURRENT_SECOND`, `CURRENT_SECONDS_UNIX`), and
  `LINE_COMMENT`, `BLOCK_COMMENT_START`, `BLOCK_COMMENT_END` where the
  language of the file has them. A word can be rewritten,
  `${TM_FILENAME/(.*)\..+$/$1/}`, with `$1`, `${1:/upcase}`,
  `${1:/downcase}` and `${1:/capitalize}` in what is put back. Every other
  word (`CLIPBOARD`, `TM_SELECTED_TEXT`, `TM_DIRECTORY`, `WORKSPACE_NAME`,
  `CURRENT_TIMEZONE_OFFSET`, `UUID` and the rest) becomes what the snippet gives in its place,
  `${CLIPBOARD:nothing}`, or a gap with its own name in it. Not read: a gap
  that is rewritten as it is typed (it is a plain gap), the conditions of a
  rewriting (`${1:+yes}`), and the snippets VS Code keeps for one user
  outside the project. A gap inside the word of another gap becomes a gap
  next to it.
- **The skeleton of an empty file.** A `Dockerfile` (also `Dockerfile.dev`
  and `web.dockerfile`), a workflow of GitHub Actions
  (`.github/workflows/*.yml` or `.yaml`) and a page (`.html`) that is still
  empty says so in grey where its first line will be: "Type ! and press Tab
  for the skeleton of a Dockerfile." Nothing is written into the file by
  itself. `!`, or the key that asks for suggestions (Ctrl+Space) in the
  empty file, offers the skeleton as a suggestion; taken, it stands in the
  file with its gaps (the image and its tag, the name of the workflow, its
  branch and its job), indented as the file is. In a file that has anything
  in it `!` is an exclamation mark. A Java or Kotlin file still gets its
  `package` line and its class as it is made; that is the core's doing and
  is not changed by this.
- **Tags in templates.** A template of Jinja or Django (`.jinja`, `.jinja2`,
  `.j2`, `.djhtml`) or ERB (`.erb`) that is a page is coloured as a page,
  and tags are abbreviated in its text as in any page, also right after a
  mark of the template language (`{% block body %}div.card`). Inside a mark,
  `{% … %}`, `{{ … }}`, `{# … #}`, `<% … %>`, nothing is offered: what is
  written there is the template's own language. Whether a template is a page
  is read off its name: `page.html.j2` and `show.html.erb` are, and so is a
  name that says nothing more (`page.jinja`, `show.erb`); `site.yml.j2` is
  YAML and is coloured as YAML, with no tags offered; `nginx.conf.j2` is
  text with the marks of Jinja coloured. The marks themselves are not
  coloured inside a page: there is one grammar for a file, and it is the
  page's.
- **The note over a name.** With a language server, the pointer over a name
  shows what the server knows about it, under the name, with the code in it
  in the colours of the editor. Below that it says where the name is
  defined: the file and the line, which is a link there, and the line
  itself, so a value is read without going anywhere.
- **Colours of the code.** Besides the words of the language, text, numbers
  and comments, names are told apart by what they name: what is called (a
  function where it is defined and where it is used), a type or a class, and
  the name a value is given under (a key of an object, a field, an argument
  passed by its name). A plain variable keeps the colour of the text. In
  Python the grammar itself knows only what is called; the editor adds the
  types written in annotations and the names of passed arguments from where
  they stand.
- **Selected code** shows on every line, whoever wrote it, also while the
  keyboard is somewhere else. The tint of your lines and of the agent's runs
  on under the line numbers, as one band from the edge of the editor.

The first time the editor is opened it takes the user through a setup of three
dialogs and a tour of hints between them, in this order: agents, then code
(back to back, since a task needs both), hints on Home, hints in the first task,
the tracker, hints on Issues. Each dialog says where it stands ("Set up · 2 of
3"), and every dialog and hint names the part of the tour it belongs to: Tasks,
Review or Issues. A hint rings one thing on screen with a card beside it that
points at it; "Next" and "Back", or the arrow keys, move between the hints, and
a line at the foot of the window says so. Where a hint says so, pressing the
ringed thing is the way on. The hints on Home end at Start: the box can be typed
into while they wait, and pressing Start starts the task and moves the tour on.
The hints of Review wait for that task's first turn to be over (or for its agent
to ask something), with a card that says so, dims nothing and can be skipped;
then they go through the conversation, what changed, the checks, a commit and a
merge, and the Projects bar, in that task. "Next" at Start goes on without a
task and leaves Review out. The last hint is on Settings › About, where "The
first-run setup and its hints" are opened again. A part in which nothing was
connected has nothing to point at and is left out. "Skip the tour" or Escape on
a hint ends the hints; the tracker's dialog still comes if it is ahead. Trackers:
Linear and Jira, each with a key that is checked. Agents: the ones
the editor comes with; command-line agents found on this computer, from the
list Orca knows (Claude Code, Codex, Cursor, Antigravity, Gemini, Copilot,
OpenCode, Qwen Code, Kimi, Qoder, CodeBuddy, Trae and more), each added as an
agent in a terminal with one press; agents of the ACP registry (Cursor,
Copilot, Qwen Code, Kimi Code, Qoder, CodeBuddy, MiniMax Code, GLM and
others); agents with an API key; Claude's agent pointed at DeepSeek, Kimi,
GLM, Qwen, MiniMax or OpenRouter; and a local or self-hosted model. The editor
calls no model itself, so a key or a model of another maker is always given
to an agent, in its environment. Code: GitHub, GitLab and Docker, with what is
connected and how to connect the rest, and a folder that becomes a project.
Escape puts the first run aside, and Settings opens it again. Of the
ready-made agents only Claude Code in a terminal was tried against the real
thing; the others are written from the registry and the makers' documentation.

An agent that does not speak ACP runs in a terminal instead. Add it in
Settings as an agent of your own and tick "It runs in a terminal". A task then
shows that terminal in place of the conversation; what you send is typed into
the program, and you can type into it yourself. Write `{message}` among the
arguments where the program takes a first message (`claude --model haiku
{message}`): it is then started with yours. Without that, the first message
is typed, and a program that opens with a question of its own, as Claude does
when it asks whether to trust a new folder, takes the Enter for its answer. The editor cannot read what
such a program means, so a turn is taken to be over when the program has
printed nothing for a moment (2.5 seconds), and "your turn" may also mean that
it is asking you something. Line marks, checkpoints, Changes and checks work
as with any agent. Such a program races like any agent and builds for a team;
it cannot plan or review for one, because the editor cannot read its answer.
There are no tool calls in the conversation, no
questions to answer there, no settings in the head, no pictures, no cost, and
none of the editor's own tools. What goes with a message is typed to it in
words: a file by its path, text as it is. A program started again is told what was said
before as one long message.

Not checked: anything on Windows or Linux (the CI is written and has never
run); GitLab, Bitbucket, Linear and Jira against the real services; Codex and Gemini; the
real language servers for Rust and Go, and `pylsp` for Python (the ones
for TypeScript and JavaScript and for Python, Pyright, were tried by hand;
the tests use a practice server, and one test of the core runs Pyright on a
project with its own environment when the computer has it); the
screenshot with a real browser, the real iOS simulator and Android emulator
(the device tabs were written on a Mac with neither Xcode nor the Android
tools; starting an emulator, touch through `adb` and `idb`, and light and
dark are written from the tools' documentation; a built app was installed
and started on a real simulator once, by hand, and never on a real
emulator), and a notification of the real system (the tests use
stand-ins for each); Sentry and SonarQube against the real services (each
is tested against a stand-in server that answers in the documented shapes);
a tool server with a real agent (the practice agent says back what it was
given); GitHub's deployments against the real GitHub (GitLab's were read
from a real project); acting on a real pipeline (reading one was tried
against a GitLab pipeline of fifty jobs; no job was started or stopped
there); waking the real Claude in a conversation that was brought in; the
command-line programs of Codex and Gemini as agents in a terminal (Claude's
was tried by hand: started with a message, its question about the folder
answered in the terminal, a second message of two lines typed into it); the
views for a service against a real project in FastAPI, Django or Rails (the
API view is tested against a server of the tests' own that describes itself
as FastAPI does, and against one that answers the introspection query with a
schema written for the tests in the form the GraphQL specification gives: no
real GraphQL server was asked; gRPC is tested against the practice service,
`ae-mock-agent grpc`, a real server over HTTP/2 built with the same library
as the client, and no server in Go, Java or Python was asked; the reading of migrations and the finding of jobs, on files
written for the tests; a job was never put on a real Celery queue); a
database in a real container (Docker is off on this Mac; the tests use a
stand-in that answers as `psql` in a container would) and MySQL at all (its
side is written from the client's documentation). PostgreSQL through `psql`
of this computer and SQLite were tried for real: tables, rows, the refusal
to write, and a trial of migrations there and back. The checks of Infra were
never run with a real Terraform or Helm (this Mac has neither; the tests use
stand-ins that say what the real ones might), and its reading was tried only
on files written for the tests, not on the infrastructure of a real project.
Tests from the code: the browser tests use stand-ins for pytest and vitest.
The real pytest 9.1, vitest 5.1, cargo and go were run through the core by a
test of the core that is started by hand (`cargo test -p ae-core --test
testrun -- --ignored`) on small projects written for it; jest was never run
(its report is read as vitest's, which has the same form), nor any runner on
a real project of the user's, nor the marks in the window of the app. vitest
5 does not start under Node 20, which is what a login shell finds first on
the author's Mac: there the run says so in the Tests tab.
