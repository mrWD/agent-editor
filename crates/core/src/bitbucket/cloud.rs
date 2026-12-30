//! Bitbucket Cloud, over version 2.0 of its API.

use super::{Api, Bitbucket, at, checks, flag, list, number, of_branch, reported, request_state, text};
use crate::ci::{Job, Pipeline, Run, State, in_path, short, worst};
use crate::details::{Detail, Note, sorted};
use crate::hosts::{Approval, Comment, Request, RequestBranch, parse_time};
use anyhow::{Result, anyhow, bail};
use regex::Regex;
use serde_json::{Value, json};
use std::collections::{HashMap, HashSet};
use std::time::Duration;

/// How many pages of a list are read. Past that it is cut.
const MOST_PAGES: usize = 5;
/// How long a merge that Bitbucket does behind the scenes is waited for, a second at a time.
const MERGE_LOOKS: usize = 60;

pub(super) struct Cloud(pub(super) Bitbucket);

/// `/repositories/workspace/repository`, with every sign that would mean something else made plain.
fn repository(slug: &str) -> String {
    slug.split('/').fold("/repositories".to_string(), |path, piece| format!("{path}/{}", in_path(piece)))
}

fn request_place(slug: &str, number: u64) -> String {
    format!("{}/pullrequests/{number}", repository(slug))
}

/// A piece of text inside a question in Bitbucket's own language.
fn quoted(piece: &str) -> String {
    format!("\"{}\"", piece.replace('\\', "\\\\").replace('"', "\\\""))
}

/// The name of a thing by its id, which Bitbucket writes in braces, as a piece of an address.
fn braced(uuid: &str) -> Result<String> {
    let bare = uuid.trim_matches(['{', '}']);
    if bare.is_empty() || bare.len() > 64 || !bare.bytes().all(|byte| byte.is_ascii_hexdigit() || byte == b'-') {
        bail!("That is not the id of a pipeline or a step");
    }
    Ok(format!("%7B{bare}%7D"))
}

/// Whether a request's branch is in the repository it is to be merged into, and not in a fork.
fn is_own(request: &Value) -> bool {
    let from = at(request, "/source/repository/full_name");
    !from.is_empty() && from.eq_ignore_ascii_case(&at(request, "/destination/repository/full_name"))
}

/// The last word on each build. One that was run again under the same key is told of twice.
fn last_words(mut builds: Vec<Value>) -> Vec<Value> {
    builds.sort_by_key(|build| std::cmp::Reverse(parse_time(&text(build, "updated_on"))));
    let mut seen = HashSet::new();
    builds.retain(|build| seen.insert(text(build, "key")));
    builds
}

/// Whether it conflicts with its target, out of the checks Bitbucket makes before a merge.
/// `None` when it could not tell.
fn mergeable(held: &[Value]) -> Option<bool> {
    let git = held.iter().find(|check| text(check, "type") == "git_mergeability_check")?;
    match text(git, "reason").as_str() {
        "clean" => Some(true),
        "conflicts" => Some(false),
        _ => None,
    }
}

/// What the reviewers say, and whether the repository wants more of them to approve first.
fn review(request: &Value, held: &[Value]) -> &'static str {
    let said = |word: &str| list(request, "/participants").any(|one| text(one, "state") == word);
    let wants = held.iter().any(|check| flag(check, "blocking") && at(check, "/check/kind").contains("approvals"));
    match () {
        () if said("changes_requested") => "changes_requested",
        () if wants => "review_required",
        () if said("approved") || list(request, "/participants").any(|one| flag(one, "approved")) => "approved",
        () => "none",
    }
}

fn read_request(item: &Value, builds: Vec<Value>, held: &[Value]) -> Request {
    let state = request_state(&text(item, "state"));
    Request {
        number: number(item, "id"),
        title: text(item, "title"),
        url: at(item, "/links/html/href"),
        state,
        draft: flag(item, "draft"),
        mergeable: mergeable(held),
        checks: checks(&last_words(builds)),
        review: review(item, held),
    }
}

fn read_branch(item: &Value) -> RequestBranch {
    let id = number(item, "id");
    RequestBranch {
        number: id,
        name: format!("PR #{id}"),
        title: text(item, "title"),
        url: at(item, "/links/html/href"),
        state: request_state(&text(item, "state")),
        draft: flag(item, "draft"),
        branch: at(item, "/source/branch/name"),
        base: at(item, "/destination/branch/name"),
        own: is_own(item),
        author: at(item, "/author/display_name"),
        updated_at: parse_time(&text(item, "updated_on")),
        body: at(item, "/summary/raw"),
    }
}

/// A person is named in a text by an id, `@{5b10…}`: here by the name, where it is known.
fn with_names(body: &str, people: &HashMap<String, String>) -> String {
    let mention = Regex::new(r"@\{([^}\s]+)\}").expect("the pattern is written right");
    mention
        .replace_all(body, |found: &regex::Captures| match people.get(&found[1]) {
            Some(name) => format!("@{name}"),
            None => found[0].to_string(),
        })
        .into_owned()
}

fn read_detail(item: &Value, comments: &[Value]) -> Detail {
    let users = [item.get("author")]
        .into_iter()
        .chain(list(item, "/participants").map(|one| one.get("user")))
        .chain(comments.iter().map(|comment| comment.get("user")))
        .flatten();
    let people: HashMap<String, String> = users
        .map(|user| (text(user, "account_id"), text(user, "display_name")))
        .filter(|(id, name)| !id.is_empty() && !name.is_empty())
        .collect();
    let mut notes: Vec<Note> = comments
        .iter()
        .filter(|comment| !flag(comment, "deleted") && !flag(comment, "pending"))
        .map(|comment| Note {
            author: at(comment, "/user/display_name"),
            at: parse_time(&text(comment, "created_on")),
            body: with_names(&at(comment, "/content/raw"), &people),
            kind: "comment",
            about: at(comment, "/inline/path"),
        })
        .collect();
    for one in list(item, "/participants") {
        let about = match text(one, "state").as_str() {
            "approved" => "approved",
            "changes_requested" => "asked for changes",
            _ => continue,
        };
        notes.push(Note {
            author: at(one, "/user/display_name"),
            at: parse_time(&text(one, "participated_on")),
            body: String::new(),
            kind: "review",
            about: about.to_string(),
        });
    }
    let branch = read_branch(item);
    Detail {
        source: "bitbucket",
        key: format!("#{}", branch.number),
        title: branch.title,
        url: branch.url,
        state: text(item, "state").to_lowercase(),
        draft: branch.draft,
        author: branch.author,
        assignees: Vec::new(),
        reviewers: list(item, "/reviewers").map(|one| text(one, "display_name")).collect(),
        labels: Vec::new(),
        created_at: parse_time(&text(item, "created_on")),
        updated_at: branch.updated_at,
        body: with_names(&branch.body, &people),
        links: Vec::new(),
        notes: sorted(notes),
        branch: Some(branch.branch),
        base: Some(branch.base),
    }
}

/// Where a pipeline or a step of one stands.
fn state_of(item: &Value) -> State {
    match at(item, "/state/name").as_str() {
        "COMPLETED" => match at(item, "/state/result/name").as_str() {
            "SUCCESSFUL" => "passed",
            "STOPPED" => "canceled",
            "NOT_RUN" => "skipped",
            // FAILED, ERROR, and EXPIRED: it was not started in time.
            _ => "failed",
        },
        // Held for a person to let it go on.
        _ if ["PAUSED", "HALTED"].contains(&at(item, "/state/stage/name").as_str()) => "manual",
        "IN_PROGRESS" => "running",
        _ => "pending",
    }
}

/// The pipelines for the newest commit among those listed, the last one of each kind: a branch and
/// a request have one each, and so has every one started by hand.
fn newest(mut listed: Vec<Value>) -> Vec<Value> {
    listed.sort_by_key(|pipeline| std::cmp::Reverse(number(pipeline, "build_number")));
    let commit = listed.first().map(|pipeline| at(pipeline, "/target/commit/hash")).unwrap_or_default();
    let mut seen = HashSet::new();
    listed.retain(|pipeline| {
        let kind = ["/target/type", "/target/selector/type", "/target/selector/pattern"].map(|part| at(pipeline, part));
        at(pipeline, "/target/commit/hash") == commit && seen.insert(kind)
    });
    listed
}

fn read_run(slug: &str, pipeline: &Value, steps: &[Value]) -> Run {
    let (uuid, build) = (text(pipeline, "uuid"), number(pipeline, "build_number"));
    let url = format!("https://{}/{slug}/pipelines/results/{build}", super::CLOUD);
    let what = match (at(pipeline, "/target/type"), at(pipeline, "/target/selector/type")) {
        (target, _) if target == "pipeline_pullrequest_target" => " for the pull request".to_string(),
        (_, selector) if selector == "custom" => format!(" · {}", at(pipeline, "/target/selector/pattern")),
        _ => String::new(),
    };
    let jobs = steps
        .iter()
        .enumerate()
        .map(|(place, step)| {
            let id = text(step, "uuid");
            Job {
                // A step is started by the ids of both.
                id: format!("{}:{}", uuid.trim_matches(['{', '}']), id.trim_matches(['{', '}'])),
                name: Some(text(step, "name")).filter(|name| !name.is_empty()).unwrap_or(format!("Step {}", place + 1)),
                stage: String::new(),
                state: state_of(step),
                url: format!("{url}/steps/{}", in_path(&id)),
                allowed_to_fail: false,
            }
        })
        .collect();
    Run {
        id: uuid.trim_matches(['{', '}']).to_string(),
        name: format!("Pipeline #{build}{what}"),
        state: state_of(pipeline),
        url,
        jobs,
        reviews: Vec::new(),
    }
}

/// The way of merging to ask for: what was wished for if the target branch takes it. `Err` says what
/// it takes instead, for the user to choose; what is not known is left to Bitbucket to refuse.
fn strategy(request: &Value, squash: bool) -> Result<&'static str> {
    let takes: Vec<&str> = list(request, "/destination/branch/merge_strategies").filter_map(Value::as_str).collect();
    let wished: &[&'static str] = match squash {
        true => &["squash", "squash_fast_forward"],
        // Any that keeps the commits. The branch's own favourite is asked for first below.
        false => &["merge_commit", "rebase_merge", "fast_forward", "rebase_fast_forward"],
    };
    let favourite = at(request, "/destination/branch/default_merge_strategy");
    let mut taken = wished.iter().copied().filter(|one| takes.is_empty() || takes.contains(one));
    let found = taken.clone().find(|one| *one == favourite).or_else(|| taken.next());
    found.ok_or_else(|| {
        let base = at(request, "/destination/branch/name");
        match squash {
            true => anyhow!("Bitbucket does not let requests into {base} be squashed: merge this one without it"),
            false => anyhow!("Bitbucket lets requests into {base} be merged only squashed: merge this one so"),
        }
    })
}

impl Cloud {
    /// A list, page after page, as far as `pages` go.
    fn all(&self, place: &str, pages: usize) -> Result<Vec<Value>> {
        let mut found = Vec::new();
        let mut next = place.to_string();
        for _ in 0..pages {
            let page = self.0.get(&next)?;
            found.extend(list(&page, "/values").cloned());
            next = text(&page, "next");
            if next.is_empty() {
                break;
            }
        }
        Ok(found)
    }

    fn whole(&self, slug: &str, number: u64) -> Result<Value> {
        self.0.get(&request_place(slug, number))
    }

    fn builds(&self, slug: &str, number: u64) -> Result<Vec<Value>> {
        self.all(&format!("{}/statuses?pagelen=100", request_place(slug, number)), MOST_PAGES)
    }

    /// Waits for a merge that takes longer than an answer may. `task` is where Bitbucket says how it goes.
    fn wait_for_merge(&self, slug: &str, number: u64, task: Option<&str>) -> Result<()> {
        for _ in 0..MERGE_LOOKS {
            std::thread::sleep(Duration::from_secs(1));
            // It answers with an error of its own when the merge came to nothing.
            if let Some(task) = task {
                self.0.get(task)?;
            }
            let now = self.whole(slug, number)?;
            if text(&now, "state") == "MERGED" {
                return Ok(());
            }
            if flag(&now, "queued") {
                bail!("Bitbucket put the pull request into its merge queue: it is merged when its turn comes");
            }
        }
        bail!("Bitbucket is still merging the pull request. Look at it again in a minute.")
    }
}

impl Api for Cloud {
    fn whose(&self) -> Result<(String, String)> {
        let me = self.0.get("/user")?;
        let uuid = text(&me, "uuid");
        if uuid.is_empty() {
            bail!("Bitbucket did not say whose token this is");
        }
        Ok((uuid, text(&me, "display_name")))
    }

    fn request(&self, slug: &str, branch: &str) -> Result<Option<Request>> {
        let question = in_path(&format!("source.branch.name = {}", quoted(branch)));
        let states = ["OPEN", "MERGED", "DECLINED", "SUPERSEDED"].map(|state| format!("&state={state}")).concat();
        let place = format!("{}/pullrequests?q={question}{states}&sort=-id&pagelen=20", repository(slug));
        let mut listed = self.all(&place, 1)?;
        // A fork may have a branch of the same name.
        listed.retain(is_own);
        let Some(id) = of_branch(listed).map(|request| number(&request, "id")) else { return Ok(None) };
        // The list leaves out who reviews it. The three are asked side by side: each takes its time.
        let (item, builds, held) = std::thread::scope(|scope| {
            let builds = scope.spawn(|| self.builds(slug, id));
            let held = scope.spawn(|| self.0.get(&format!("{}/mergeability/checks", request_place(slug, id))));
            (self.whole(slug, id), builds.join(), held.join())
        });
        let (item, builds) = (item?, builds.map_err(|_| anyhow!("Reading the checks failed"))??);
        // Without the word on conflicts the rest is still worth showing: it is then not known.
        let held = held.ok().and_then(Result::ok).map(|held| list(&held, "/values").cloned().collect::<Vec<_>>());
        Ok(Some(read_request(&item, builds, &held.unwrap_or_default())))
    }

    fn open_requests(&self, slug: &str) -> Result<Vec<RequestBranch>> {
        let place = format!("{}/pullrequests?state=OPEN&sort=-updated_on&pagelen=50", repository(slug));
        Ok(self.all(&place, 2)?.iter().map(read_branch).collect())
    }

    fn request_by_number(&self, slug: &str, number: u64) -> Result<RequestBranch> {
        Ok(read_branch(&self.whole(slug, number)?))
    }

    fn detail(&self, slug: &str, number: u64) -> Result<Detail> {
        let comments = self.all(&format!("{}/comments?pagelen=100", request_place(slug, number)), MOST_PAGES)?;
        Ok(read_detail(&self.whole(slug, number)?, &comments))
    }

    fn create_request(&self, slug: &str, branch: &str, base: &str, title: &str, body: &str) -> Result<()> {
        let request = json!({
            "title": title,
            "description": body,
            "source": { "branch": { "name": branch } },
            "destination": { "branch": { "name": base } },
        });
        self.0.post(&format!("{}/pullrequests", repository(slug)), &request).map(drop)
    }

    fn comments(&self, slug: &str, number: u64) -> Result<Vec<Comment>> {
        let listed = self.all(&format!("{}/comments?pagelen=100", request_place(slug, number)), MOST_PAGES)?;
        Ok(listed
            .iter()
            .filter(|one| !flag(one, "deleted") && !flag(one, "pending"))
            // An answer is settled with the comment it stands under.
            .filter(|one| one.get("parent").is_none_or(Value::is_null))
            .filter(|one| one.get("resolution").is_none_or(Value::is_null))
            .filter(|one| one.get("inline").is_some_and(Value::is_object))
            .map(|one| Comment {
                id: super::number(one, "id").to_string(),
                author: Some(at(one, "/user/display_name")).filter(|name| !name.is_empty()).unwrap_or("someone".into()),
                at: parse_time(&at(one, "/created_on")),
                path: Some(at(one, "/inline/path")).filter(|path| !path.is_empty()),
                line: one.pointer("/inline/to").or(one.pointer("/inline/from")).and_then(Value::as_u64),
                body: at(one, "/content/raw").trim().to_string(),
                url: at(one, "/links/html/href"),
            })
            .collect())
    }

    fn reply(&self, slug: &str, number: u64, comment: u64, body: &str) -> Result<()> {
        let answer = json!({ "content": { "raw": body }, "parent": { "id": comment } });
        self.0.post(&format!("{}/comments", request_place(slug, number)), &answer).map(drop)
    }

    fn merge(&self, slug: &str, number: u64, squash: bool, delete_branch: bool) -> Result<()> {
        let request = self.whole(slug, number)?;
        let wish = json!({ "merge_strategy": strategy(&request, squash)?, "close_source_branch": delete_branch });
        let answer = self.0.post(&format!("{}/merge", request_place(slug, number)), &wish)?;
        // 202: it goes on behind the scenes, or waits in the queue the branch has.
        match answer.status {
            202 => {
                self.wait_for_merge(slug, number, answer.location.as_deref().filter(|task| task.starts_with("http")))
            }
            _ => Ok(()),
        }
    }

    fn approval(&self, slug: &str, number: u64) -> Result<Approval> {
        let request = self.whole(slug, number)?;
        let gave: Vec<&Value> = list(&request, "/participants").filter(|one| flag(one, "approved")).collect();
        let mine = gave.iter().any(|one| at(one, "/user/uuid") == self.0.me);
        Ok(Approval {
            by: gave.iter().map(|one| at(one, "/user/display_name")).collect(),
            mine,
            // A word on one's own work says nothing: it is not offered.
            can_approve: !mine && at(&request, "/author/uuid") != self.0.me,
            can_take_back: mine,
        })
    }

    fn approve(&self, slug: &str, number: u64, approve: bool) -> Result<()> {
        let place = format!("{}/approve", request_place(slug, number));
        if approve { self.0.post(&place, &Value::Null) } else { self.0.delete(&place, &Value::Null) }.map(drop)
    }

    fn set_ready(&self, slug: &str, number: u64, ready: bool) -> Result<()> {
        let title = text(&self.whole(slug, number)?, "title");
        self.0.put(&request_place(slug, number), &json!({ "title": title, "draft": !ready })).map(drop)
    }

    fn pipeline(&self, slug: &str, branch: &str, request: Option<u64>) -> Result<Option<Pipeline>> {
        let of_repository = format!("{}/pipelines", repository(slug));
        let ask = |question: String| self.all(&format!("{of_repository}?{question}&sort=-created_on"), 1);
        let mut listed = ask(format!("target.branch={}&pagelen=30", in_path(branch)))?;
        if let Some(number) = request {
            // Those made for a request are not said to be the branch's: they are looked for among the last ones of all.
            let of_request = |one: &Value| {
                at(one, "/target/type") == "pipeline_pullrequest_target"
                    && (one.pointer("/target/pullrequest/id").and_then(Value::as_u64) == Some(number)
                        || at(one, "/target/source") == branch)
            };
            listed.extend(ask("pagelen=50".into())?.into_iter().filter(of_request));
        }
        let found = newest(listed);
        let Some(first) = found.first() else {
            // No pipeline of Bitbucket's own: some other service may build the request.
            let Some(number) = request else { return Ok(None) };
            let commit = at(&self.whole(slug, number)?, "/source/commit/hash");
            return Ok(reported(&last_words(self.builds(slug, number)?), &commit));
        };
        let commit = short(&at(first, "/target/commit/hash"));
        let mut runs = Vec::new();
        for pipeline in &found {
            let steps = format!("{of_repository}/{}/steps?pagelen=100", braced(&text(pipeline, "uuid"))?);
            runs.push(read_run(slug, pipeline, &self.all(&steps, MOST_PAGES)?));
        }
        Ok(Some(Pipeline { state: worst(runs.iter().map(|run| run.state)), commit, runs }))
    }

    fn pipeline_act(&self, slug: &str, branch: &str, what: &str, id: &str) -> Result<()> {
        let of_repository = format!("{}/pipelines", repository(slug));
        let (place, body) = match what {
            "runNew" => {
                let target = json!({ "type": "pipeline_ref_target", "ref_type": "branch", "ref_name": branch });
                (of_repository, json!({ "target": target }))
            }
            "cancelRun" => (format!("{of_repository}/{}/stopPipeline", braced(id)?), Value::Null),
            "playJob" => {
                let (pipeline, step) = id.split_once(':').ok_or_else(|| anyhow!("That is not the id of a step"))?;
                (format!("{of_repository}/{}/steps/{}/start", braced(pipeline)?, braced(step)?), Value::Null)
            }
            _ => bail!("Bitbucket has no way to do that from here: open the pipeline on Bitbucket"),
        };
        self.0.post(&place, &body).map(drop)
    }

    fn runs_pipelines(&self) -> bool {
        true
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn pull(id: u64, state: &str) -> Value {
        json!({ "id": id, "title": "Limit logins", "state": state, "draft": false,
            "summary": { "raw": "Five a minute. @{a1} asked." }, "author": { "display_name": "Bob Ray", "uuid": "{b}" },
            "source": { "branch": { "name": "fix/logins" }, "repository": { "full_name": "acme/shop" } },
            "destination": { "branch": { "name": "main" }, "repository": { "full_name": "Acme/shop" } },
            "links": { "html": { "href": format!("https://bitbucket.org/acme/shop/pull-requests/{id}") } },
            "created_on": "2026-11-10T08:00:00.000000+00:00", "updated_on": "2026-11-12T19:05:30.000000+00:00" })
    }

    #[test]
    fn a_request_says_whether_it_conflicts_what_its_builds_say_and_who_holds_it() {
        let build = |key: &str, state: &str, at: &str| json!({ "key": key, "state": state, "updated_on": at });
        let builds = vec![
            build("unit", "FAILED", "2026-11-12T10:00:00+00:00"),
            build("unit", "SUCCESSFUL", "2026-11-12T11:00:00+00:00"),
        ];
        let git = |reason: &str| json!({ "type": "git_mergeability_check", "reason": reason });
        let request = read_request(&pull(1, "OPEN"), builds, &[git("clean")]);
        assert_eq!((request.number, request.state, request.mergeable, request.review), (1, "open", Some(true), "none"));
        assert_eq!(request.checks.state, "passed", "only the last word on a build counts");
        assert!(request.ready());
        assert_eq!(read_request(&pull(1, "OPEN"), vec![], &[git("conflicts")]).mergeable, Some(false));
        assert_eq!(read_request(&pull(1, "OPEN"), vec![], &[]).mergeable, None, "Bitbucket could not tell");

        let mut held = pull(1, "OPEN");
        let wants =
            json!({ "type": "standard_merge_check", "blocking": true, "check": { "kind": "minimum_approvals" } });
        assert_eq!(read_request(&held, vec![], std::slice::from_ref(&wants)).review, "review_required");
        held["participants"] = json!([{ "state": "approved", "approved": true }]);
        assert_eq!(read_request(&held, vec![], &[]).review, "approved");
        held["participants"] = json!([{ "state": "approved", "approved": true }, { "state": "changes_requested" }]);
        assert_eq!(read_request(&held, vec![], &[wants]).review, "changes_requested");
        assert_eq!(read_request(&pull(1, "SUPERSEDED"), vec![], &[]).state, "closed");
    }

    #[test]
    fn of_several_requests_of_a_branch_the_open_one_counts_and_then_the_last() {
        let id = |found: Vec<Value>| of_branch(found).map(|one| number(&one, "id"));
        assert_eq!(id(vec![pull(3, "MERGED"), pull(2, "OPEN"), pull(1, "DECLINED")]), Some(2));
        assert_eq!(id(vec![pull(1, "DECLINED"), pull(3, "MERGED")]), Some(3));
        assert_eq!(id(vec![]), None);
        let mut fork = pull(1, "OPEN");
        fork["source"]["repository"]["full_name"] = json!("someone/shop");
        assert!(is_own(&pull(1, "OPEN")) && !is_own(&fork));
        fork["source"]["repository"] = Value::Null;
        assert!(!is_own(&fork), "the fork is gone");
    }

    #[test]
    fn a_request_is_read_whole_with_the_names_of_the_people_in_it() {
        let mut item = pull(1, "OPEN");
        item["reviewers"] = json!([{ "display_name": "Ann Lee" }]);
        item["participants"] = json!([{ "user": { "display_name": "Ann Lee", "account_id": "a1" }, "state": "approved",
            "participated_on": "2026-11-12T10:00:00+00:00" }, { "user": { "display_name": "Cy" }, "state": null }]);
        let comments = [
            json!({ "id": 7, "content": { "raw": "@{a1} five is enough, @{zz}" }, "user": { "display_name": "Bob Ray" },
                "created_on": "2026-11-11T10:00:00+00:00", "inline": { "path": "src/login.ts", "to": 4 } }),
            json!({ "id": 8, "deleted": true, "content": { "raw": "" }, "user": { "display_name": "Cy" } }),
        ];
        let whole = read_detail(&item, &comments);
        assert_eq!((whole.source, whole.key.as_str(), whole.state.as_str()), ("bitbucket", "#1", "open"));
        assert_eq!(whole.body, "Five a minute. @Ann Lee asked.");
        assert_eq!((whole.branch.as_deref(), whole.base.as_deref()), (Some("fix/logins"), Some("main")));
        let notes: Vec<_> =
            whole.notes.iter().map(|note| (note.kind, note.about.as_str(), note.body.as_str())).collect();
        assert_eq!(notes, [("comment", "src/login.ts", "@Ann Lee five is enough, @{zz}"), ("review", "approved", "")]);
    }

    #[test]
    fn a_pipeline_is_the_runs_of_the_newest_commit_with_their_steps() {
        let run = |build: u64, commit: &str, kind: &str| {
            json!({ "uuid": format!("{{0-{build}}}"), "build_number": build, "state": { "name": "IN_PROGRESS", "stage": { "name": "PAUSED" } },
                "target": { "type": kind, "commit": { "hash": commit }, "selector": { "type": "branches", "pattern": "**" } } })
        };
        let branch = "pipeline_ref_target";
        let found = newest(vec![
            run(7, "aaa", branch),
            run(9, "bbb", branch),
            run(8, "bbb", branch),
            run(10, "bbb", "pipeline_pullrequest_target"),
        ]);
        let builds: Vec<u64> = found.iter().map(|one| number(one, "build_number")).collect();
        assert_eq!(builds, [10, 9], "the older commit is history, and so is what was run again");

        let steps = [
            json!({ "uuid": "{a-1}", "name": "Test", "state": { "name": "COMPLETED", "result": { "name": "SUCCESSFUL" } } }),
            json!({ "uuid": "{a-2}", "name": "Deploy", "state": { "name": "PENDING", "stage": { "name": "PAUSED" } } }),
            json!({ "uuid": "{a-3}", "state": { "name": "COMPLETED", "result": { "name": "NOT_RUN" } } }),
        ];
        let read = read_run("acme/shop", &found[0], &steps);
        assert_eq!((read.name.as_str(), read.state), ("Pipeline #10 for the pull request", "manual"));
        assert_eq!(read.url, "https://bitbucket.org/acme/shop/pipelines/results/10");
        let jobs: Vec<_> = read.jobs.iter().map(|job| (job.name.as_str(), job.state)).collect();
        assert_eq!(jobs, [("Test", "passed"), ("Deploy", "manual"), ("Step 3", "skipped")]);
        assert_eq!(read.jobs[1].id, "0-10:a-2");
        assert_eq!(read.jobs[1].url, "https://bitbucket.org/acme/shop/pipelines/results/10/steps/%7Ba-2%7D");
    }

    #[test]
    fn a_merge_is_asked_for_in_a_way_the_target_branch_takes() {
        let mut request = pull(1, "OPEN");
        assert_eq!(strategy(&request, true).unwrap(), "squash", "what it takes is not said");
        assert_eq!(strategy(&request, false).unwrap(), "merge_commit");
        request["destination"]["branch"]["merge_strategies"] = json!(["fast_forward", "rebase_fast_forward"]);
        request["destination"]["branch"]["default_merge_strategy"] = json!("rebase_fast_forward");
        assert_eq!(strategy(&request, false).unwrap(), "rebase_fast_forward", "the branch's own favourite first");
        assert!(strategy(&request, true).unwrap_err().to_string().contains("into main be squashed"));
        request["destination"]["branch"]["merge_strategies"] = json!(["squash_fast_forward"]);
        assert_eq!(strategy(&request, true).unwrap(), "squash_fast_forward");
        assert!(strategy(&request, false).unwrap_err().to_string().contains("only squashed"));
    }

    #[test]
    fn what_stands_in_an_address_or_a_question_cannot_mean_something_else() {
        assert_eq!(repository("acme/sh op"), "/repositories/acme/sh%20op");
        assert_eq!(quoted("fix/\"x\\"), "\"fix/\\\"x\\\\\"");
        assert_eq!(braced("{0f-1a}").unwrap(), "%7B0f-1a%7D");
        for odd in ["", "{}", "../x", "a/b", "0f%2F"] {
            assert!(braced(odd).is_err(), "{odd}");
        }
    }
}
