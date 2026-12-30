import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { deflateSync } from 'node:zlib';

/**
 * Stand-ins for the command-line tools the core calls: `gh`, `glab` and `docker`,
 * and for the programs the Preview runs: a browser that takes screenshots, Xcode's
 * `xcrun`, Android's `adb` and `emulator`, `idb`, which taps on a simulator, and
 * `terraform` and `helm`, which check infrastructure files.
 * They are shell scripts. The first three are in a folder that is first on the
 * core's PATH; the core is told where the others are (`AE_BROWSER`, `AE_XCRUN`,
 * `AE_ADB`, `AE_EMULATOR`, `AE_IDB`, `AE_TERRAFORM`, `AE_HELM`), so the real tools
 * are never reached.
 * Each one writes every call to `<name>.log` next to itself and keeps what it
 * "knows" in files under `state/`.
 *
 * Two more stand in for the runners of tests, and live in a project, where the real ones do: the
 * Python of an environment that knows `-m pytest` (`writePythonEnv`), and `vitest` among a
 * project's installed packages (`writeVitest`). They run nothing: they read the files of tests
 * and write the report the real runner would.
 */

/** The pull request `gh pr create` makes when a project has no template of its own. */
export const PULL_READY = pullTemplate({});

/** What a pull request looks like to `gh pr view`. The stand-in fills in the number and the slug. */
export function pullTemplate(options: {
  checks?: 'passed' | 'failed' | 'pending' | 'none';
  mergeable?: 'MERGEABLE' | 'CONFLICTING' | 'UNKNOWN';
  review?: '' | 'APPROVED' | 'CHANGES_REQUESTED' | 'REVIEW_REQUIRED';
  draft?: boolean;
}): string {
  const run = (status: string, conclusion: string) => ({ __typename: 'CheckRun', status, conclusion });
  const rollup = {
    passed: [run('COMPLETED', 'SUCCESS')],
    failed: [run('COMPLETED', 'FAILURE')],
    pending: [run('COMPLETED', 'SUCCESS'), run('IN_PROGRESS', '')],
    none: [],
  }[options.checks ?? 'passed'];
  // No spaces: the stand-in finds a request by the text `"number":128,`.
  return JSON.stringify({
    number: '__NUMBER__',
    title: 'TITLE',
    url: 'https://github.com/__SLUG__/pull/__NUMBER__',
    state: 'OPEN',
    isDraft: options.draft ?? false,
    mergeable: options.mergeable ?? 'MERGEABLE',
    reviewDecision: options.review ?? '',
    statusCheckRollup: rollup,
    // Opened by somebody else, so the user of the tests ("e2e") may approve it.
    author: { login: 'anna' },
    latestReviews: [],
  }).replace('"__NUMBER__"', '__NUMBER__');
}

const GH = String.raw`#!/bin/sh
# A stand-in for the GitHub command line. It never leaves this machine.
here="$(cd "$(dirname "$0")" && pwd)"
echo "$@" | tr '\n' ' ' >> "$here/gh.log"
echo >> "$here/gh.log"

slug=""; head=""; prev=""
for word in "$@"; do
  [ "$prev" = "-R" ] && slug="$word"
  [ "$prev" = "--head" ] && head="$word"
  prev="$word"
done
flat() { printf '%s' "$1" | tr '/' '_'; }
state="$here/state/gh/$(flat "$slug")"

case "$1 $2" in
  "auth status") exit 0 ;;
  "issue list")
    if [ -f "$state/issues.json" ]; then cat "$state/issues.json"; else echo "[]"; fi ;;
  "auth token") echo "gho_stand_in_token" ;;
  "repo create")
    # A new repository "on GitHub" is a bare one on this machine, and git is told to use it for the address.
    bare="$(dirname "$here")/remotes/$3.git"
    mkdir -p "$bare" && git init -q --bare "$bare"
    git config --global "url.$bare.insteadOf" "https://github.com/e2e/$3.git"
    echo "https://github.com/e2e/$3" ;;
  "config get") echo "https" ;;
  "issue view")
    # One issue, whole: what a test wrote for its number.
    if [ -f "$state/issue-$3.json" ]; then cat "$state/issue-$3.json"; else echo "GraphQL: Could not resolve to an Issue with the number of $3." >&2; exit 1; fi ;;
  "pr list")
    # The open pull requests of a repository: what a test wrote, or none.
    if [ -f "$state/pulls.json" ]; then cat "$state/pulls.json"; else echo "[]"; fi ;;
  "pr view")
    case "$3" in
      *[!0-9]*)
        file="$state/pull-$(flat "$3").json"
        if [ -f "$file" ]; then cat "$file"; else echo "no pull requests found for branch \"$3\"" >&2; exit 1; fi ;;
      *)
        # A request asked for by its number is asked for whole: what a test wrote for it, else the request as it is.
        if [ -f "$state/whole-$3.json" ]; then cat "$state/whole-$3.json"; exit 0; fi
        for file in "$state"/pull-*.json; do
          [ -f "$file" ] || continue
          if grep -q "\"number\":$3," "$file"; then cat "$file"; exit 0; fi
        done
        echo "GraphQL: Could not resolve to a PullRequest with the number of $3." >&2; exit 1 ;;
    esac ;;
  "pr create")
    mkdir -p "$state"
    template="$state/template.json"
    [ -f "$template" ] || template="$here/state/gh/template.json"
    count=$(ls "$state" | grep -c '^pull-')
    number=$((128 + count))
    sed "s/__NUMBER__/$number/g; s|__SLUG__|$slug|g" "$template" > "$state/pull-$(flat "$head").json"
    echo "https://github.com/$slug/pull/$number" ;;
  "pr ready")
    # Out of draft, or back into it with --undo.
    from='"isDraft":true'; to='"isDraft":false'
    case " $* " in *" --undo "*) from='"isDraft":false'; to='"isDraft":true' ;; esac
    for file in "$state"/pull-*.json; do
      [ -f "$file" ] || continue
      if grep -q "\"number\":$3," "$file"; then sed "s/$from/$to/" "$file" > "$file.tmp" && mv "$file.tmp" "$file"; fi
    done ;;
  "pr review")
    # Only an approval, by the user of the tests.
    for file in "$state"/pull-*.json; do
      [ -f "$file" ] || continue
      if grep -q "\"number\":$3," "$file"; then
        sed 's/"latestReviews":\[\]/"latestReviews":[{"author":{"login":"e2e"},"state":"APPROVED"}]/; s/"reviewDecision":"[A-Z_]*"/"reviewDecision":"APPROVED"/' "$file" > "$file.tmp" && mv "$file.tmp" "$file"
      fi
    done ;;
  "api user") echo "e2e" ;;
  "pr merge")
    for file in "$state"/pull-*.json; do
      [ -f "$file" ] || continue
      if grep -q "\"number\":$3," "$file"; then
        sed 's/"state":"OPEN"/"state":"MERGED"/' "$file" > "$file.tmp" && mv "$file.tmp" "$file"
      fi
    done ;;
  "api graphql")
    # The open review threads of a pull request: asked with owner=, name= and number=.
    owner=""; name=""; number=""
    for word in "$@"; do
      case "$word" in
        owner=*) owner=$(printf '%s' "$word" | sed 's/^owner=//') ;;
        name=*) name=$(printf '%s' "$word" | sed 's/^name=//') ;;
        number=*) number=$(printf '%s' "$word" | sed 's/^number=//') ;;
      esac
    done
    file="$here/state/gh/$owner"_"$name/threads-$number.json"
    if [ -f "$file" ]; then cat "$file"; else echo '{"data":{"repository":{"pullRequest":{"reviewThreads":{"nodes":[]}}}}}'; fi ;;
  "api --hostname") echo '{}' ;;
  "api repos/"*"/actions/jobs/"*"/logs") echo "HTTP 404: Not Found" >&2; exit 1 ;;
  "api repos/"*"/pending_deployments")
    # The environments a run waits on for people to approve: what a test wrote for the run, or none.
    slug=$(printf '%s' "$2" | sed 's|^repos/||; s|/actions/.*||')
    run=$(printf '%s' "$2" | sed 's|.*/runs/||; s|/.*||')
    file="$here/state/gh/$(flat "$slug")/pending-$run.json"
    if [ -f "$file" ]; then cat "$file"; else echo "[]"; fi ;;
  "api --method")
    # An approval of what a run waits on. Refused with what a test wrote; else the run and its
    # waiting jobs go on, and nothing waits any more.
    slug=$(printf '%s' "$4" | sed 's|^repos/||; s|/actions/.*||')
    run=$(printf '%s' "$4" | sed 's|.*/runs/||; s|/.*||')
    folder="$here/state/gh/$(flat "$slug")"
    if [ -f "$folder/refuse-approval" ]; then cat "$folder/refuse-approval" >&2; exit 1; fi
    if [ -f "$folder/runs.json" ]; then
      sed "s/\"databaseId\":$run,\([^}]*\)\"status\":\"waiting\"/\"databaseId\":$run,\1\"status\":\"in_progress\"/" "$folder/runs.json" > "$folder/runs.json.tmp" && mv "$folder/runs.json.tmp" "$folder/runs.json"
    fi
    if [ -f "$folder/jobs-$run.json" ]; then
      sed 's/"status":"waiting"/"status":"in_progress"/g' "$folder/jobs-$run.json" > "$folder/jobs.tmp" && mv "$folder/jobs.tmp" "$folder/jobs-$run.json"
    fi
    echo "[]" > "$folder/pending-$run.json"
    echo "[]" ;;
  "api repos/"*"/deployments/"*)
    # How one deployment stands: what a test wrote for its number, or nothing yet.
    slug=$(printf '%s' "$2" | sed 's|^repos/||; s|/deployments.*||')
    number=$(printf '%s' "$2" | sed 's|.*/deployments/||; s|/.*||')
    file="$here/state/gh/$(flat "$slug")/deploy-$number.json"
    if [ -f "$file" ]; then cat "$file"; else echo "[]"; fi ;;
  "api repos/"*"/deployments?"*)
    # The deployments of a repository: what a test wrote, whatever branch or commit is asked for.
    slug=$(printf '%s' "$2" | sed 's|^repos/||; s|/deployments.*||')
    file="$here/state/gh/$(flat "$slug")/deploys.json"
    if [ -f "$file" ]; then cat "$file"; else echo "[]"; fi ;;
  "run list")
    # The runs of a branch, newest first: what a test wrote, or none.
    if [ -f "$state/runs.json" ]; then cat "$state/runs.json"; else echo "[]"; fi ;;
  "run view")
    if [ "$3" = "--job" ]; then
      # The log of a failed job: what a test wrote for it, or GitHub's refusal.
      if [ -f "$state/log-$4.txt" ]; then cat "$state/log-$4.txt"; exit 0; fi
      echo "log not found: $4" >&2; exit 1
    fi
    if [ -f "$state/jobs-$3.json" ]; then cat "$state/jobs-$3.json"; else echo '{"jobs":[]}'; fi ;;
  "run rerun")
    # A run started again is a run in progress, and so are its jobs that had failed.
    run="$3"; [ "$3" = "--job" ] && run=""
    for file in "$state/runs.json" "$state"/jobs-*.json; do
      [ -f "$file" ] || continue
      sed 's/"status":"completed","conclusion":"failure"/"status":"in_progress","conclusion":""/g' "$file" > "$file.tmp" && mv "$file.tmp" "$file"
    done ;;
  "run cancel")
    for file in "$state/runs.json" "$state"/jobs-*.json; do
      [ -f "$file" ] || continue
      sed 's/"status":"in_progress","conclusion":""/"status":"completed","conclusion":"cancelled"/g' "$file" > "$file.tmp" && mv "$file.tmp" "$file"
    done ;;
  *) echo "unexpected call: $*" >&2; exit 2 ;;
esac
`;

const GLAB = String.raw`#!/bin/sh
# A stand-in for the GitLab command line. Nobody is signed in, and nothing is asked of GitLab.
here="$(cd "$(dirname "$0")" && pwd)"
echo "$@" | tr '\n' ' ' >> "$here/glab.log"
echo >> "$here/glab.log"
echo "glab stand-in: not signed in" >&2
exit 1
`;

const DOCKER = String.raw`#!/bin/sh
# A stand-in for Docker. No container is started: "running" containers are lines in a file,
# one file per compose project, and a named volume is a file that remembers its project.
here="$(cd "$(dirname "$0")" && pwd)"
# One call, one line, written in one go: several calls may be logged at the same moment.
printf '%s\n' "$(echo "$@" | tr '\n' ' ')" >> "$here/docker.log"
state="$here/state/docker"
mkdir -p "$state/volumes"

if [ "$1" = "info" ]; then
  if [ -f "$state/engine-down" ]; then echo "Cannot connect to the Docker daemon" >&2; exit 1; fi
  # What it has for all its containers: four processors and a little over 8 GB.
  if [ "$3" = "{{.NCPU}} {{.MemTotal}}" ]; then echo "4 8215977984"; exit 0; fi
  echo "29.0.0"
  exit 0
fi

project=""; file=""; prev=""; last=""; inside=""
for word in "$@"; do
  [ "$prev" = "-p" ] && project="$word"
  [ "$prev" = "-f" ] && file="$word"
  [ "$prev" = "exec" ] && [ -z "$inside" ] && inside="$word"
  prev="$word"; last="$word"
done
running="$state/$project.running"

# One service of the compose file as it is once "up". The worker stops with code 3 right after its start.
container() {
  if [ "$1" = "worker" ]; then
    printf '{"Service":"worker","State":"exited","ExitCode":3,"Publishers":[]}\n'
    return
  fi
  # The file is JSON written with two spaces a level: a service starts and ends four spaces in.
  port=$(sed -n "/^    \"$1\": {/,/^    }/p" "$file" | grep -o '"published": *"[0-9]*"' | head -1 | grep -o '[0-9][0-9]*')
  [ -z "$port" ] && port=0
  printf '{"Service":"%s","State":"running","ExitCode":0,"Publishers":[{"PublishedPort":%s,"TargetPort":5432}]}\n' "$1" "$port"
}

# Every running container of every compose project: its project, then its service.
all_running() {
  for one in "$state"/*.running; do
    [ -f "$one" ] || continue
    of=$(basename "$one" .running)
    grep '"State":"running"' "$one" | sed 's/.*"Service":"\([^"]*\)".*/\1/' | while read -r service; do
      echo "$of $service"
    done
  done
}

# What a container "uses": a database more than the rest.
memory_of() {
  case "$1" in db) echo "120MiB" ;; cache) echo "18MiB" ;; *) echo "64MiB" ;; esac
}

without() {
  if [ -f "$running" ]; then
    grep -v "\"Service\":\"$1\"" "$running" > "$running.tmp"
    mv "$running.tmp" "$running"
  fi
}

case "$*" in
  *" exec "*)
    # A shell "inside" the container: a plain shell of this machine with the service's name as its prompt.
    echo "A shell in $project-$inside-1"
    PS1="$inside# " exec /bin/sh ;;
  *" config --format json")
    # What of the task's environment reached Docker, for the tests to read.
    env | grep '^SHOP_' | sort > "$state/$project.env"
    # The test projects write their compose file as JSON, which is also YAML: reading it is printing it.
    # Docker names volumes after the project it is asked about; the test files say __PROJECT__ there.
    sed "s/__PROJECT__/$project/g" "$file" ;;
  *" ps --all --format json") [ -f "$running" ] && cat "$running"; exit 0 ;;
  "ps --format json")
    all_running | while read -r of service; do
      printf '{"ID":"%s-%s","Names":"%s-%s-1","Labels":"com.docker.compose.project=%s,com.docker.compose.service=%s","State":"running"}\n' "$of" "$service" "$of" "$service" "$of" "$service"
    done ;;
  "stats --no-stream --format json")
    all_running | while read -r of service; do
      printf '{"ID":"%s-%s","Name":"%s-%s-1","MemUsage":"%s / 7.651GiB"}\n' "$of" "$service" "$of" "$service" "$(memory_of "$service")"
    done ;;
  "system df --format json")
    printf '{"Type":"Images","Size":"2.2GB"}\n{"Type":"Local Volumes","Size":"0B"}\n' ;;
  "system df -v --format json")
    list=""
    for one in "$state"/volumes/*; do
      [ -f "$one" ] || continue
      [ -n "$list" ] && list="$list,"
      list="$list{\"Name\":\"$(basename "$one")\",\"Labels\":\"com.docker.compose.project=$(cat "$one")\",\"Size\":\"84.2MB\"}"
    done
    printf '{"Images":[],"Containers":[],"Volumes":[%s]}\n' "$list" ;;
  "volume rm "*)
    if [ ! -f "$state/volumes/$3" ]; then echo "Error response from daemon: get $3: no such volume" >&2; exit 1; fi
    rm -f "$state/volumes/$3" ;;
  *" up -d"*)
    # The services to start are named after the flags; none named means every service of the file.
    wanted=""; after=""
    for word in "$@"; do
      if [ -n "$after" ]; then
        case "$word" in -*) ;; *) wanted="$wanted $word" ;; esac
      fi
      [ "$word" = "up" ] && after=1
    done
    if [ -z "$wanted" ]; then
      for name in web db cache legacy worker; do
        grep -q "^    \"$name\": {" "$file" && wanted="$wanted $name"
      done
    fi
    touch "$running"
    for name in $wanted; do
      without "$name"
      container "$name" >> "$running"
      echo " Container $project-$name-1  Started"
    done
    # The named volumes of the file are made with the first start.
    sed -n '/^  "volumes": {/,/^  }/p' "$file" | grep -o '"name": *"[^"]*"' | sed 's/.*"\([^"]*\)"$/\1/' | while read -r volume; do
      [ -f "$state/volumes/$volume" ] || echo "$project" > "$state/volumes/$volume"
    done ;;
  *" logs --follow"*)
    echo "$last-1  | database system is ready to accept connections"
    exec sleep 60 ;;
  *" rm --stop --force --volumes "*) without "$last" ;;
  *" down"*)
    rm -f "$running"
    case "$*" in
      *"--volumes"*)
        for one in "$state"/volumes/*; do
          if [ -f "$one" ] && [ "$(cat "$one")" = "$project" ]; then rm -f "$one"; fi
        done ;;
    esac ;;
  *" stop "*) without "$last" ;;
  *) echo "unexpected call: $*" >&2; exit 2 ;;
esac
exit 0
`;

const BROWSER = String.raw`#!/bin/sh
# A stand-in for Chrome. No page is drawn: the "screenshot" is a picture that lies ready next to it.
here="$(cd "$(dirname "$0")" && pwd)"
# One write for each call: the core runs several of these at once, and two writes of one call could be split by another's.
printf '%s\n' "$(echo "$*" | tr '\n' ' ')" >> "$here/browser.log"
# What the core is configured with is not passed on to the programs it starts.
if env | grep -q '^AE_'; then echo "the settings of the core were passed on" >> "$here/browser.log"; fi
file=""; height=""; url=""
for word in "$@"; do
  case "$word" in
    --screenshot=*) file=$(printf '%s' "$word" | sed 's/^--screenshot=//') ;;
    --window-size=*) height=$(printf '%s' "$word" | sed 's/^.*,//') ;;
    http://*) url="$word" ;;
  esac
done
# Asked to write a page out as it stands after its scripts ran, it asks the page's own server what
# that is, under a name of its own: a test's site answers that name with the page "as a browser shows it".
case " $* " in *" --dump-dom "*)
  curl -s -H 'X-Stand-In: after-scripts' "$url"
  exit 0 ;;
esac
[ -n "$file" ] || { echo "no --screenshot= was given" >&2; exit 2; }
# What a browser does: it asks for the page it was sent to and, once the app's page in it has
# loaded, for the wait that page asks for, saying how high its window is.
curl -s -o /dev/null "$url"
[ -f "$here/state/browser/never-loads" ] || curl -s -o /dev/null "$url/settle?h=$height"
if [ -f "$here/state/browser/fails" ]; then echo "The browser stand-in was told to fail" >&2; exit 1; fi
cp "$here/state/browser/page.png" "$file"
`;

const XCRUN = String.raw`#!/bin/sh
# A stand-in for Xcode's xcrun. No simulator is started: a "simulator" is a line in a file,
# and its "screen" is one of two pictures that lie ready, in turn.
here="$(cd "$(dirname "$0")" && pwd)"
# One write for each call: the core runs several of these at once, and two writes of one call could be split by another's.
printf '%s\n' "$(echo "$*" | tr '\n' ' ')" >> "$here/xcrun.log"
state="$here/state/xcrun"
state_of() { cat "$state/$1.state" 2>/dev/null || echo Shutdown; }

case "$1 $2" in
  "simctl list")
    if [ -f "$state/no-simctl" ]; then
      echo 'xcrun: error: unable to find utility "simctl", not a developer tool or in PATH' >&2; exit 72
    fi
    if [ "$3" = devicetypes ]; then
      # The kinds of simulator the tests named, each with a profile that says how many pixels make a point.
      printf '{"devicetypes":['
      sep=""
      for kind in $(cut -d'|' -f4 "$state/devices.txt" | grep . | sort -u); do
        printf '%s{"identifier":"%s","bundlePath":"%s/types/%s.simdevicetype"}' "$sep" "$kind" "$state" "$kind"
        sep=","
      done
      printf ']}\n'
      exit 0
    fi
    # devices.txt: one simulator on each line, as "udid|name|runtime|kind"; the runtime is iOS-27-0 when not said.
    printf '{"devices":{'
    rsep=""
    for runtime in $(awk -F'|' 'NF { print ($3 == "" ? "iOS-27-0" : $3) }' "$state/devices.txt" | sort -u); do
      printf '%s"com.apple.CoreSimulator.SimRuntime.%s":[' "$rsep" "$runtime"
      rsep=","
      sep=""
      while IFS='|' read -r udid name own kind; do
        [ -n "$udid" ] || continue
        [ -n "$own" ] || own=iOS-27-0
        [ "$own" = "$runtime" ] || continue
        printf '%s{"udid":"%s","name":"%s","state":"%s","isAvailable":true,"deviceTypeIdentifier":"%s"}' "$sep" "$udid" "$name" "$(state_of "$udid")" "$kind"
        sep=","
      done < "$state/devices.txt"
      printf ']'
    done
    printf '}}\n' ;;
  "simctl bootstatus")
    [ -f "$state/slow" ] && sleep 1
    echo Booted > "$state/$3.state" ;;
  "simctl shutdown") echo Shutdown > "$state/$3.state" ;;
  "simctl openurl")
    [ "$(state_of "$3")" = Booted ] || { echo "Unable to lookup in current state: Shutdown" >&2; exit 149; }
    echo "$4" > "$state/$3.url" ;;
  "simctl io")
    [ "$(state_of "$3")" = Booted ] || { echo "Unable to lookup in current state: Shutdown" >&2; exit 149; }
    count=$(cat "$state/$3.shots" 2>/dev/null || echo 0)
    count=$((count + 1))
    echo "$count" > "$state/$3.shots"
    # Like the real one, it writes the file it is told, even one called "-", and prints no picture.
    if [ $((count % 2)) = 1 ]; then cat "$state/screen-a.png" > "$6"; else cat "$state/screen-b.png" > "$6"; fi
    echo "Wrote screenshot to: $6" >&2 ;;
  "simctl ui") exit 0 ;;
  "simctl install")
    [ "$(state_of "$3")" = Booted ] || { echo "Unable to lookup in current state: Shutdown" >&2; exit 149; }
    if [ -f "$state/will-not-install" ]; then
      echo "An error was encountered processing the command (code=1): This app could not be installed at this time." >&2; exit 1
    fi
    echo "$4" > "$state/$3.installed" ;;
  "plutil -extract")
    # The last word is the Info.plist of a built app, which a real build does not write as text. Here
    # what the app calls itself lies in a file beside it. Asked for the scale of a kind of simulator,
    # it says what the test wrote into the profile of that kind.
    for word in "$@"; do last="$word"; done
    if [ "$3" = capabilities.ArtworkTraits.ArtworkDeviceScaleFactor ]; then
      cat "$(dirname "$last")/scale" 2>/dev/null || { echo "$last: No value at that key path" >&2; exit 1; }
      exit 0
    fi
    cat "$(dirname "$last")/bundle-id" 2>/dev/null || {
      echo "$last: Could not extract value, error: No value at that key path or invalid key path: CFBundleIdentifier" >&2; exit 1
    } ;;
  "simctl launch")
    count=$(cat "$state/$4.launches" 2>/dev/null || echo 0)
    echo $((count + 1)) > "$state/$4.launches"
    echo "$5" > "$state/$4.launched"
    echo "$5: 4242" ;;
  "open -a") exit 0 ;;
  *) echo "unexpected call: $*" >&2; exit 2 ;;
esac
`;

const IDB = String.raw`#!/bin/sh
# A stand-in for idb, which taps and types on a simulator. It takes every touch and writes it down,
# and keeps which way a simulator is turned and, for one the test made fold, how far it is open.
# The elements of an app on a simulator are what a test wrote into <udid>.elements, one on each line
# as "id|label|type|x|y|width|height" in points: describe-point tells the one under a point, and
# wait, tap and set-value matched by id (AXUniqueId) or label (AXLabel) find one or say it is not there.
here="$(cd "$(dirname "$0")" && pwd)"
printf '%s
' "$(echo "$*" | tr '
' ' ')" >> "$here/idb.log"
state="$here/state/xcrun"
for word in "$@"; do last="$word"; done
udid=""
previous=""
for word in "$@"; do [ "$previous" = "--udid" ] && udid="$word"; previous="$word"; done
case "$1" in
  describe)
    # The "screens" of the xcrun stand-in are 60 by 130 pixels: three pixels to a point.
    echo '{"udid":"x","screen_dimensions":{"width":60,"height":130,"density":3.0,"width_points":20,"height_points":43.3333}}' ;;
  ui)
    elements="$state/$udid.elements"
    case "$2" in
      describe-point)
        # The point is the last two words.
        x=""; y=""
        for word in "$@"; do x="$y"; y="$word"; done
        [ -f "$elements" ] || { echo '{"AXUniqueId":null,"AXLabel":null,"type":"Application"}'; exit 0; }
        awk -F'|' -v x="$x" -v y="$y" '
          !done && NF >= 7 && x >= $4 && x < $4 + $6 && y >= $5 && y < $5 + $7 {
            printf "{\"AXUniqueId\":\"%s\",\"AXLabel\":\"%s\",\"type\":\"%s\",\"enabled\":true}\n", $1, $2, $3; done = 1
          }
          END { if (!done) print "{\"AXUniqueId\":null,\"AXLabel\":null,\"type\":\"Application\"}" }' "$elements" ;;
      wait|tap|set-value)
        key=""; previous=""
        for word in "$@"; do [ "$previous" = "--match-key" ] && key="$word"; previous="$word"; done
        # A tap at a point is matched by nothing: it is taken as it is.
        [ -n "$key" ] || exit 0
        # The element is the first word after "--"; set-value has its text after it.
        seen=""; value=""
        for word in "$@"; do
          if [ -n "$seen" ] && [ -z "$value" ]; then value="$word"; fi
          [ "$word" = "--" ] && seen=1
        done
        field=1; [ "$key" = AXLabel ] && field=2
        awk -F'|' -v f="$field" -v v="$value" '$f == v { found = 1 } END { exit !found }' "$elements" 2>/dev/null           || { echo "No element matches $key=$value within 5s" >&2; exit 1; } ;;
      *) exit 0 ;;
    esac ;;
  rotation)
    if [ "$last" = "--json" ]; then
      printf '{"orientation": "%s"}\n' "$(cat "$state/$udid.rotation" 2>/dev/null || echo PORTRAIT)"
    else
      echo "$last" > "$state/$udid.rotation"
    fi ;;
  hinge)
    [ -f "$state/$udid.folds" ] || { echo "The simulator runtime does not support hinge motion" >&2; exit 1; }
    if [ "$last" = "--json" ]; then
      printf '{"angle": %s}\n' "$(cat "$state/$udid.folds")"
    else
      echo "$last" > "$state/$udid.folds"
    fi ;;
  *) echo "unexpected call: $*" >&2; exit 2 ;;
esac
`;

const EMULATOR = String.raw`#!/bin/sh
# A stand-in for Android's emulator. It lists the names a test wrote, and "starts" one by adding a
# line to what the adb stand-in lists: no window, no Android.
here="$(cd "$(dirname "$0")" && pwd)"
printf '%s
' "$(echo "$*" | tr '
' ' ')" >> "$here/emulator.log"
adb="$here/state/adb"
case "$1" in
  -list-avds)
    # The real one prints a line of its own news first.
    echo "INFO    | Storing crashdata in: /tmp/android/emu-crash.db, detection is enabled for process: 4242"
    cat "$here/state/emulator/avds.txt" 2>/dev/null; exit 0 ;;
  -avd)
    echo "emulator-5556          device product:sdk_gphone64 model:sdk_gphone64 transport_id:7" >> "$adb/devices.txt"
    echo "$2" > "$adb/emulator-5556.name" ;;
  *) echo "unexpected call: $*" >&2; exit 2 ;;
esac
`;

const ADB = String.raw`#!/bin/sh
# A stand-in for Android's adb. No emulator is there: an "emulator" is a line in a file,
# and its "screen" is a picture that lies ready.
here="$(cd "$(dirname "$0")" && pwd)"
# One write for each call: the core runs several of these at once, and two writes of one call could be split by another's.
printf '%s\n' "$(echo "$*" | tr '\n' ' ')" >> "$here/adb.log"
state="$here/state/adb"
serial=""
if [ "$1" = "-s" ]; then serial="$2"; shift 2; fi

case "$1 $2" in
  "devices -l")
    echo "List of devices attached"
    # devices.txt: the lines as adb prints them.
    [ -f "$state/devices.txt" ] && cat "$state/devices.txt"
    echo ;;
  "emu avd") cat "$state/$serial.name" 2>/dev/null || exit 1; echo OK ;;
  "shell getprop") if [ "$3" = sys.boot_completed ]; then echo 1; else echo 15; fi ;;
  "shell input") exit 0 ;;
  "shell cmd") exit 0 ;;
  # The emulators of the tests draw at 420 dots an inch: their screens of 54 by 120 pixels are 21 by 46 points.
  "shell wm") echo "Physical density: 420" ;;
  "emu rotate") echo OK ;;
  "emu kill")
    grep -v "^$serial " "$state/devices.txt" > "$state/devices.tmp"
    mv "$state/devices.tmp" "$state/devices.txt"
    echo "OK: killing emulator, bye bye" ;;
  "reverse --list") cat "$state/$serial.reverse" 2>/dev/null; exit 0 ;;
  "reverse --remove")
    grep -v " $3 " "$state/$serial.reverse" > "$state/$serial.reverse.tmp"
    mv "$state/$serial.reverse.tmp" "$state/$serial.reverse" ;;
  "reverse tcp:"*) echo "UsbFfs $2 $3" >> "$state/$serial.reverse" ;;
  "shell am")
    # The address comes last, still in the quotes the shell of the device would take off.
    for word in "$@"; do last="$word"; done
    echo "$last" > "$state/$serial.url"
    echo "Starting: Intent { act=android.intent.action.VIEW }" ;;
  "exec-out screencap") cat "$state/screen.png" ;;
  "exec-out uiautomator")
    # The layout of the app on the emulator, as a test wrote it; an empty screen without one.
    cat "$state/$serial.layout.xml" 2>/dev/null       || printf '<?xml version="1.0" encoding="UTF-8"?><hierarchy rotation="0"></hierarchy>'
    echo "UI hierchary dumped to: /dev/tty" ;;
  "install -r")
    for word in "$@"; do last="$word"; done
    echo "Performing Streamed Install"
    if [ -f "$state/will-not-install" ]; then
      echo "adb: failed to install $last: Failure [INSTALL_FAILED_UPDATE_INCOMPATIBLE: Existing package signatures do not match newer version]" >&2; exit 1
    fi
    echo "$last" > "$state/$serial.installed"
    echo "Success" ;;
  "shell monkey")
    echo "$4" > "$state/$serial.launched"
    echo "Events injected: 1" ;;
  *) echo "unexpected call: $*" >&2; exit 2 ;;
esac
`;

const TERRAFORM = String.raw`#!/bin/sh
# A stand-in for Terraform. It reaches no cloud and changes nothing: it says what a real one might.
# A folder that holds broken.tf does not validate.
here="$(cd "$(dirname "$0")" && pwd)"
printf '%s\n' "$*" >> "$here/terraform.log"
case "$1" in
  validate)
    if [ -f broken.tf ]; then
      echo "Error: Unsupported block type"
      echo "  on broken.tf line 1: Blocks of type \"resorce\" are not expected here."
      exit 1
    fi
    echo "Success! The configuration is valid." ;;
  plan)
    echo "  # aws_s3_bucket.exports will be destroyed"
    echo "Plan: 1 to add, 1 to change, 1 to destroy."
    [ -f slow.tf ] && sleep 30
    exit 0 ;;
  *) echo "unexpected call: $*" >&2; exit 2 ;;
esac
`;

const HELM = String.raw`#!/bin/sh
# A stand-in for Helm. It installs nothing: it prints what the chart of its folder "renders" to.
here="$(cd "$(dirname "$0")" && pwd)"
printf '%s\n' "$*" >> "$here/helm.log"
case "$1" in
  template)
    echo "---"
    echo "# Source: $(basename "$PWD")/templates/web.yaml"
    echo "kind: Deployment" ;;
  *) echo "unexpected call: $*" >&2; exit 2 ;;
esac
`;

const BREW = String.raw`#!/bin/sh
# A stand-in for Homebrew. "brew install gh" puts the stand-in for gh back where it was, from the
# copy kept in state/brew; a test takes a stand-in away to see a tool missing. It fails when
# state/brew/fails holds what it is to say.
here="$(cd "$(dirname "$0")" && pwd)"
printf '%s
' "$*" >> "$here/brew.log"
if [ -f "$here/state/brew/fails" ]; then cat "$here/state/brew/fails" >&2; exit 1; fi
case "$1" in
  install)
    [ -f "$here/state/brew/$2" ] || { echo "Error: No available formula with the name "$2"." >&2; exit 1; }
    cp "$here/state/brew/$2" "$here/$2" && chmod +x "$here/$2"
    echo "==> Pouring $2" ;;
  *) echo "unexpected call: $*" >&2; exit 2 ;;
esac
`;

/** The stand-ins the core finds by name; it is pointed at each of them too (`AE_GH`, `AE_GLAB`, `AE_DOCKER`). */
export const STAND_INS = ['gh', 'glab', 'docker'] as const;
/** The stand-ins the core is pointed at one by one, instead of finding them on its PATH. */
export const NAMED_STAND_INS = ['browser', 'xcrun', 'adb', 'emulator', 'idb', 'terraform', 'helm', 'brew'] as const;
export type StandIn = (typeof STAND_INS)[number] | (typeof NAMED_STAND_INS)[number];

/** A PNG of one colour, made here so that no picture file has to be kept with the tests. */
export function png(width: number, height: number, [red, green, blue]: [number, number, number]): Buffer {
  const table = Array.from({ length: 256 }, (_, n) => {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    return c >>> 0;
  });
  const check = (bytes: Buffer) => {
    let c = 0xffffffff;
    for (const byte of bytes) c = table[(c ^ byte) & 0xff]! ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  const part = (kind: string, body: Buffer) => {
    const named = Buffer.concat([Buffer.from(kind, 'latin1'), body]);
    const [length, sum] = [Buffer.alloc(4), Buffer.alloc(4)];
    length.writeUInt32BE(body.length);
    sum.writeUInt32BE(check(named));
    return Buffer.concat([length, named, sum]);
  };
  const head = Buffer.alloc(13);
  head.writeUInt32BE(width, 0);
  head.writeUInt32BE(height, 4);
  // Eight bits for each of red, green and blue.
  head.set([8, 2, 0, 0, 0], 8);
  // Each row: a zero that says "as written", then its pixels.
  const row = Buffer.concat([Buffer.from([0]), Buffer.alloc(width * 3, Buffer.from([red, green, blue]))]);
  const rows = Buffer.concat(Array.from({ length: height }, () => row));
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    part('IHDR', head),
    part('IDAT', deflateSync(rows)),
    part('IEND', Buffer.alloc(0)),
  ]);
}

/**
 * A simulator as the tests set it up. `runtime` is the system it runs, as Xcode names it (iOS-27-0 when
 * not said, watchOS-12-0 for a watch); `kind` is its kind of device, and `scale` how many pixels make a
 * point on that kind, which its profile then says. `folds` makes the idb stand-in let it fold.
 */
export type Simulator = {
  udid: string;
  name: string;
  running?: boolean;
  runtime?: string;
  kind?: string;
  scale?: number;
  folds?: number;
};

/** Says which simulators the `xcrun` stand-in lists, and which of them run. */
export function setSimulators(dir: string, simulators: Simulator[]) {
  const state = path.join(dir, 'state', 'xcrun');
  writeFileSync(
    path.join(state, 'devices.txt'),
    simulators.map((one) => `${one.udid}|${one.name}|${one.runtime ?? ''}|${one.kind ?? ''}\n`).join(''),
  );
  for (const one of simulators) {
    writeFileSync(path.join(state, `${one.udid}.state`), one.running ? 'Booted\n' : 'Shutdown\n');
    if (one.kind && one.scale) {
      const profile = path.join(state, 'types', `${one.kind}.simdevicetype`, 'Contents', 'Resources');
      mkdirSync(profile, { recursive: true });
      writeFileSync(path.join(profile, 'scale'), `${one.scale}\n`);
    }
    if (one.folds !== undefined) writeFileSync(path.join(state, `${one.udid}.folds`), `${one.folds}\n`);
  }
}

/** Whether a simulator of the `xcrun` stand-in "runs". */
export function simulatorRuns(dir: string, udid: string): boolean {
  return readFileSync(path.join(dir, 'state', 'xcrun', `${udid}.state`), 'utf8').trim() === 'Booted';
}

/** An element of an app on a device, as a test puts it there: where it stands, in the device's points or pixels. */
export type AppElement = {
  /** The id the app gave it for tests: accessibilityIdentifier, or a resource id on Android. */
  id: string;
  label: string;
  /** What idb calls its type ("Button", "TextField"), or the class of an Android view ("android.widget.Button"). */
  type: string;
  /** Left, top, width and height. */
  box: [number, number, number, number];
};

/** Puts elements on the screen of an app on a simulator: the idb stand-in describes and finds them, in points. */
export function setSimulatorApp(dir: string, udid: string, elements: AppElement[]) {
  const lines = elements.map((one) => `${one.id}|${one.label}|${one.type}|${one.box.join('|')}\n`);
  writeFileSync(path.join(dir, 'state', 'xcrun', `${udid}.elements`), lines.join(''));
}

/** Puts elements on the screen of an app on an emulator: the layout `uiautomator dump` writes, in pixels. */
export function setEmulatorApp(dir: string, serial: string, elements: AppElement[]) {
  const quote = (text: string) => text.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');
  const nodes = elements.map((one, index) => {
    const [left, top, width, height] = one.box;
    return (
      `<node index="${index}" text="" resource-id="${quote(one.id)}" class="${quote(one.type)}" ` +
      `package="com.example.shop" content-desc="${quote(one.label)}" clickable="true" enabled="true" ` +
      `bounds="[${left},${top}][${left + width},${top + height}]" />`
    );
  });
  const layout =
    `<?xml version='1.0' encoding='UTF-8' standalone='yes' ?><hierarchy rotation="0">` +
    `<node index="0" text="" resource-id="" class="android.widget.FrameLayout" package="com.example.shop" ` +
    `content-desc="" bounds="[0,0][54,120]">${nodes.join('')}</node></hierarchy>`;
  writeFileSync(path.join(dir, 'state', 'adb', `${serial}.layout.xml`), layout);
}

/** An emulator as the tests set it up. Its serial is what adb calls it: `emulator-5554`. */
export type Emulator = { serial: string; name: string };

/** Says which devices the `adb` stand-in lists: the emulators, and a phone on a cable, which is not one. */
export function setEmulators(dir: string, emulators: Emulator[]) {
  const state = path.join(dir, 'state', 'adb');
  const lines = emulators.map(
    (one, index) => `${one.serial}          device product:sdk_gphone64 model:sdk_gphone64 transport_id:${index + 1}\n`,
  );
  lines.push('1eaed69e               device usb:1-1 product:phone model:A_phone_on_a_cable transport_id:9\n');
  writeFileSync(path.join(state, 'devices.txt'), lines.join(''));
  for (const one of emulators) writeFileSync(path.join(state, `${one.serial}.name`), `${one.name}\n`);
}

/** Says which emulators the Device Manager "knows": the `emulator` stand-in lists them, running or not. */
export function setAvds(dir: string, names: string[]) {
  writeFileSync(path.join(dir, 'state', 'emulator', 'avds.txt'), names.map((name) => `${name}\n`).join(''));
}

/**
 * An app as a build for the simulator leaves it, in a folder of a task: a folder whose name ends in
 * `.app` with an Info.plist in it. `bundle` is what the `plutil` stand-in then says the app calls itself.
 */
export function writeBuiltApp(folder: string, app: string, bundle?: string): string {
  const target = path.join(folder, app);
  mkdirSync(target, { recursive: true });
  writeFileSync(path.join(target, 'Info.plist'), 'bplist00');
  if (bundle) writeFileSync(path.join(target, 'bundle-id'), `${bundle}\n`);
  return target;
}

/** An .apk as Gradle leaves it, with the note beside it that says what the app calls itself. */
export function writeBuiltApk(folder: string, apk: string, applicationId?: string): string {
  const target = path.join(folder, apk);
  mkdirSync(path.dirname(target), { recursive: true });
  writeFileSync(target, 'PK');
  if (applicationId) {
    const note = { version: 3, applicationId, elements: [{ outputFile: path.basename(apk) }] };
    writeFileSync(path.join(path.dirname(target), 'output-metadata.json'), JSON.stringify(note));
  }
  return target;
}

/** What the stand-in of a device tool keeps in one of its files; empty when the file is not there. */
export function standInNote(dir: string, tool: 'xcrun' | 'adb', file: string): string {
  const target = path.join(dir, 'state', tool, file);
  return existsSync(target) ? readFileSync(target, 'utf8').trim() : '';
}

/**
 * The Python of a project's environment, which knows one thing: `-m pytest`. It takes every
 * `def test…` at the start of a line of the files it is asked for (or of every `test_*.py`) for a
 * test, fails the ones that hold an `assert` marked `# fails`, and writes the JUnit file pytest
 * would, with the line of that `assert`. A file marked `# slow` takes it a very long time.
 */
const PYTHON = String.raw`#!/bin/sh
[ "$1" = "-m" ] && [ "$2" = "pytest" ] || { echo "stand-in python: only -m pytest is known" >&2; exit 2; }
shift 2
report=""; ids=""
for word in "$@"; do
  case "$word" in
    --junitxml=*) report=$(printf '%s' "$word" | sed 's/^--junitxml=//') ;;
    -*) ;;
    *) ids="$ids $word" ;;
  esac
done
[ -n "$ids" ] || ids=$(find . -name 'test_*.py' | sed 's|^\./||' | sort | tr '\n' ' ')
echo "============================= test session starts =============================="
environment="$VIRTUAL_ENV"; [ -n "$environment" ] || environment="no environment"
echo "stand-in pytest in $(basename "$(pwd)") with $environment"
cases=""
for id in $ids; do
  file=$(printf '%s' "$id" | sed 's/::.*//'); only=""
  case "$id" in *::*) only=$(printf '%s' "$id" | sed 's/^[^:]*:://') ;; esac
  [ -f "$file" ] || { echo "ERROR: file or directory not found: $file"; exit 4; }
  if grep -q '# slow' "$file"; then sleep 2718; fi
  module=$(printf '%s' "$file" | sed 's/\.py$//' | tr '/' '.')
  found=$(awk -v only="$only" -v module="$module" -v file="$file" '
    function done_with() {
      if (name != "" && (only == "" || only == name)) {
        if (bad) printf "<testcase classname=\"%s\" name=\"%s\" time=\"0.001\"><failure message=\"%s\">%s:%d: AssertionError</failure></testcase>\n", module, name, said, file, bad
        else printf "<testcase classname=\"%s\" name=\"%s\" time=\"0.001\" />\n", module, name
      }
      name = ""
    }
    /^def test/ { done_with(); name = $2; sub(/\(.*/, "", name); bad = 0; next }
    /^[^ \t]/ { done_with() }
    name != "" && /assert/ && /# fails/ { bad = NR; said = $0; sub(/^[ \t]*/, "", said); sub(/[ \t]*# fails.*/, "", said); gsub(/"/, "\\&quot;", said) }
    END { done_with() }' "$file")
  cases="$cases$found
"
done
failed=$(printf '%s' "$cases" | grep -c '<failure')
total=$(printf '%s' "$cases" | grep -c '<testcase')
if [ -n "$report" ]; then
  printf '<?xml version="1.0" encoding="utf-8"?><testsuites><testsuite name="pytest" tests="%s" failures="%s">%s</testsuite></testsuites>' "$total" "$failed" "$cases" > "$report"
fi
echo "=============== $failed failed, $((total - failed)) passed in 0.01s ==============="
[ "$failed" -eq 0 ] || exit 1
`;

/**
 * Gives a project an environment of Python, as `python -m venv venv` leaves one, whose Python
 * and `pytest` are stand-ins. It is in the project's folder and stays out of git, as real ones do.
 */
export function writePythonEnv(projectDir: string) {
  const programs = path.join(projectDir, 'venv', 'bin');
  mkdirSync(programs, { recursive: true });
  writeFileSync(path.join(projectDir, 'venv', 'pyvenv.cfg'), 'home = /usr/bin\nversion = 3.12.11\n');
  writeFileSync(path.join(programs, 'python'), PYTHON);
  writeFileSync(path.join(programs, 'pytest'), '#!/bin/sh\nexec "$(dirname "$0")/python" -m pytest "$@"\n');
  for (const name of ['python', 'pytest']) chmodSync(path.join(programs, name), 0o755);
}

/**
 * `vitest` as a project has it among its installed packages. It reads the files it is asked for
 * (or every `*.test.ts`), takes `describe(`, `it(` and `test(` with a name in quotes for groups
 * and tests, by how far in each stands, fails the tests whose text holds `// fails`, leaves out
 * the ones `-t` does not match the way vitest does, by calling them skipped, and writes vitest's JSON.
 */
const VITEST = String.raw`#!/usr/bin/env node
const fs = require('node:fs');
const path = require('node:path');
const args = process.argv.slice(2);
let pattern = null;
let report = null;
let files = [];
for (let at = 0; at < args.length; at++) {
  const word = args[at];
  if (word === 'run') continue;
  if (word === '-t') pattern = new RegExp(args[++at]);
  else if (word.startsWith('--outputFile.json=')) report = word.slice('--outputFile.json='.length);
  else if (!word.startsWith('-')) files.push(word);
}
const walk = (dir) =>
  fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    if (entry.name === 'node_modules' || entry.name.startsWith('.')) return [];
    const whole = path.join(dir, entry.name);
    return entry.isDirectory() ? walk(whole) : /\.test\.[jt]sx?$/.test(entry.name) ? [whole] : [];
  });
if (files.length === 0) files = walk('.').sort();
let failed = 0;
let passed = 0;
const testResults = files.map((file) => {
  const whole = path.resolve(file);
  const groups = [];
  const tests = [];
  fs.readFileSync(whole, 'utf8').split('\n').forEach((line, index) => {
    const found = /^(\s*)(describe|it|test)\(\s*(['"])(.*?)\3/.exec(line);
    const last = tests[tests.length - 1];
    if (!found) {
      if (last && last.open && /\/\/ fails/.test(line)) last.failedAt = index + 1;
      if (last && /^\s*\}\);/.test(line) && line.search(/\S/) === last.indent) last.open = false;
      return;
    }
    const indent = found[1].length;
    while (groups.length > 0 && groups[groups.length - 1].indent >= indent) groups.pop();
    if (found[2] === 'describe') groups.push({ indent, name: found[4] });
    else tests.push({ indent, title: found[4], ancestorTitles: groups.map((group) => group.name), open: !/\}\);\s*$/.test(line) });
  });
  const assertionResults = tests.map((test) => {
    const fullName = [...test.ancestorTitles, test.title].join(' > ');
    const base = { ancestorTitles: test.ancestorTitles, fullName, title: test.title, failureMessages: [] };
    if (pattern && !pattern.test(fullName)) return { ...base, status: 'skipped' };
    if (!test.failedAt) {
      passed += 1;
      return { ...base, status: 'passed', duration: 1 };
    }
    failed += 1;
    const said = 'AssertionError: expected 3 to be 4 // Object.is equality\n    at ' + whole + ':' + test.failedAt + ':5';
    return { ...base, status: 'failed', duration: 2, failureMessages: [said] };
  });
  const status = assertionResults.some((one) => one.status === 'failed') ? 'failed' : 'passed';
  return { assertionResults, status, message: '', name: whole };
});
console.log(' RUN  stand-in vitest ' + files.join(' ') + (pattern ? ' -t ' + pattern.source : ''));
console.log('      Tests  ' + failed + ' failed | ' + passed + ' passed (' + (failed + passed) + ')');
if (report) fs.writeFileSync(report, JSON.stringify({ numFailedTests: failed, numPassedTests: passed, success: failed === 0, testResults }));
process.exit(failed === 0 ? 0 : 1);
`;

/** Gives a project `vitest` among its installed packages: the stand-in. */
export function writeVitest(projectDir: string) {
  const programs = path.join(projectDir, 'node_modules', '.bin');
  mkdirSync(programs, { recursive: true });
  // The stand-in is CommonJS whatever the project's own package says.
  writeFileSync(path.join(programs, 'package.json'), '{ "type": "commonjs" }\n');
  writeFileSync(path.join(programs, 'vitest'), VITEST);
  chmodSync(path.join(programs, 'vitest'), 0o755);
}

/** Writes the stand-ins into `dir` and makes them runnable. */
export function writeStandIns(dir: string) {
  for (const name of ['gh', 'docker', 'browser', 'xcrun', 'adb', 'emulator', 'brew']) {
    mkdirSync(path.join(dir, 'state', name), { recursive: true });
  }
  const scripts: Record<StandIn, string> = {
    gh: GH,
    glab: GLAB,
    docker: DOCKER,
    browser: BROWSER,
    xcrun: XCRUN,
    adb: ADB,
    emulator: EMULATOR,
    idb: IDB,
    terraform: TERRAFORM,
    helm: HELM,
    brew: BREW,
  };
  for (const name of [...STAND_INS, ...NAMED_STAND_INS]) {
    const file = path.join(dir, name);
    writeFileSync(file, scripts[name]);
    chmodSync(file, 0o755);
  }
  // What the stand-in for Homebrew "installs": the stand-ins themselves.
  writeFileSync(path.join(dir, 'state', 'brew', 'gh'), GH);
  writeFileSync(path.join(dir, 'state', 'brew', 'glab'), GLAB);
  writeFileSync(path.join(dir, 'state', 'gh', 'template.json'), PULL_READY);
  // The pictures the stand-ins hand out: a "screenshot" of a page, and the "screens" of the devices.
  // No simulator and no emulator to begin with: a test says which there are.
  writeFileSync(path.join(dir, 'state', 'browser', 'page.png'), png(16, 12, [245, 181, 68]));
  writeFileSync(path.join(dir, 'state', 'xcrun', 'screen-a.png'), png(60, 130, [220, 60, 60]));
  writeFileSync(path.join(dir, 'state', 'xcrun', 'screen-b.png'), png(60, 130, [60, 60, 220]));
  writeFileSync(path.join(dir, 'state', 'adb', 'screen.png'), png(54, 120, [60, 160, 90]));
  setSimulators(dir, []);
  setAvds(dir, []);
  setEmulators(dir, []);
}

/** Every call a stand-in got so far, one per entry, as the words it was called with. */
export function callsOf(dir: string, name: StandIn): string[] {
  const file = path.join(dir, `${name}.log`);
  if (!existsSync(file)) return [];
  return readFileSync(file, 'utf8')
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);
}

/** A review comment as the tests write it. */
export type ReviewThread = { id: number; author: string; path: string; line: number; body: string; resolved?: boolean };

/** Review threads as GitHub answers them, for the `gh` stand-in to print. */
export function threadsAnswer(threads: ReviewThread[]): string {
  const nodes = threads.map((thread) => ({
    isResolved: thread.resolved ?? false,
    comments: {
      nodes: [
        {
          databaseId: thread.id,
          author: { login: thread.author },
          path: thread.path,
          line: thread.line,
          createdAt: '2026-11-12T10:00:00Z',
          body: thread.body,
          url: `https://github.com/e2e/pull#discussion_r${thread.id}`,
        },
      ],
    },
  }));
  return JSON.stringify({ data: { repository: { pullRequest: { reviewThreads: { nodes } } } } });
}

/** The folder where the `gh` stand-in keeps what it knows about one repository. */
export function ghState(dir: string, slug: string): string {
  const folder = path.join(dir, 'state', 'gh', slug.replaceAll('/', '_'));
  mkdirSync(folder, { recursive: true });
  return folder;
}
