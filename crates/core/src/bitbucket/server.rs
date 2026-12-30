//! Bitbucket Data Center, a company's own, over its REST API.
//!
//! It runs no pipelines: other services (Jenkins, Bamboo, TeamCity) build the
//! commits and report how it went. That is shown, and leads to them.

use super::{Api, Bitbucket, at, checks, counted, flag, list, number, of_branch, reported, request_state, text};
use crate::ci::{Pipeline, in_path};
use crate::details::{Detail, Note, sorted};
use crate::hosts::{Approval, Checks, Comment, Request, RequestBranch};
use anyhow::{Result, anyhow, bail};
use serde_json::{Value, json};

/// How many pages of a list are read. Past that it is cut.
const MOST_PAGES: usize = 5;

pub(super) struct Server(pub(super) Bitbucket);

/// `projects/PROJECT/repos/repository`. A person's own repository has `~name` for the project.
fn repository(slug: &str) -> String {
    let (project, name) = slug.split_once('/').unwrap_or((slug, ""));
    format!("projects/{}/repos/{}", in_path(project), in_path(name))
}

fn request_place(slug: &str, number: u64) -> String {
    format!("/api/latest/{}/pull-requests/{number}", repository(slug))
}

fn repository_of(end: &Value) -> String {
    format!("{}/{}", at(end, "/repository/project/key"), at(end, "/repository/slug"))
}

/// Whether a request's branch is in the repository it is to be merged into, and not in a fork.
fn is_own(request: &Value) -> bool {
    let (from, into) = (&request["fromRef"], &request["toRef"]);
    repository_of(from).len() > 1 && repository_of(from).eq_ignore_ascii_case(&repository_of(into))
}

/// What the reviewers say, and whether the merge is held for more of them to approve.
fn review(request: &Value, held: &Value) -> &'static str {
    let said = |word: &str| list(request, "/reviewers").any(|one| text(one, "status") == word);
    let words = |veto: &Value| format!("{} {}", text(veto, "summaryMessage"), text(veto, "detailedMessage"));
    let wants = list(held, "/vetoes").any(|veto| words(veto).to_lowercase().contains("approv"));
    match () {
        () if said("NEEDS_WORK") => "changes_requested",
        () if wants => "review_required",
        () if said("APPROVED") => "approved",
        () => "none",
    }
}

fn read_request(item: &Value, checks: Checks, held: &Value) -> Request {
    Request {
        number: number(item, "id"),
        title: text(item, "title"),
        url: at(item, "/links/self/0/href"),
        state: request_state(&text(item, "state")),
        draft: flag(item, "draft"),
        // It could not say: it is asked only about an open one.
        mergeable: held.get("conflicted").and_then(Value::as_bool).map(|conflicted| !conflicted),
        checks,
        review: review(item, held),
    }
}

fn read_branch(item: &Value) -> RequestBranch {
    let id = number(item, "id");
    RequestBranch {
        number: id,
        name: format!("PR #{id}"),
        title: text(item, "title"),
        url: at(item, "/links/self/0/href"),
        state: request_state(&text(item, "state")),
        draft: flag(item, "draft"),
        branch: at(item, "/fromRef/displayId"),
        base: at(item, "/toRef/displayId"),
        own: is_own(item),
        author: at(item, "/author/user/displayName"),
        updated_at: number(item, "updatedDate"),
        body: text(item, "description"),
    }
}

/// A comment and everything written under it, as notes about the same file.
fn notes_of(comment: &Value, about: &str, notes: &mut Vec<Note>) {
    notes.push(Note {
        author: at(comment, "/author/displayName"),
        at: number(comment, "createdDate"),
        body: text(comment, "text"),
        kind: "comment",
        about: about.to_string(),
    });
    for answer in list(comment, "/comments") {
        notes_of(answer, about, notes);
    }
}

/// `activities` is everything that happened to the request, the last thing first.
fn read_detail(item: &Value, activities: &[Value]) -> Detail {
    let mut notes = Vec::new();
    for one in activities {
        let about = match text(one, "action").as_str() {
            "COMMENTED" if text(one, "commentAction") == "ADDED" => {
                notes_of(&one["comment"], &at(one, "/commentAnchor/path"), &mut notes);
                continue;
            }
            "APPROVED" => "approved",
            "REVIEWED" => "asked for changes",
            _ => continue,
        };
        notes.push(Note {
            author: at(one, "/user/displayName"),
            at: number(one, "createdDate"),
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
        reviewers: list(item, "/reviewers").map(|one| at(one, "/user/displayName")).collect(),
        labels: Vec::new(),
        created_at: number(item, "createdDate"),
        updated_at: branch.updated_at,
        body: branch.body,
        links: Vec::new(),
        notes: sorted(notes),
        branch: Some(branch.branch),
        base: Some(branch.base),
    }
}

/// The comments about lines that nobody has settled, out of everything that happened to a request.
fn read_comments(activities: &[Value], page: &str) -> Vec<Comment> {
    activities
        .iter()
        // The last thing comes first; what was written first is read first.
        .rev()
        .filter(|one| text(one, "action") == "COMMENTED" && text(one, "commentAction") == "ADDED")
        .filter(|one| one.get("commentAnchor").is_some_and(Value::is_object))
        .filter(|one| !flag(&one["comment"], "threadResolved") && at(one, "/comment/state") != "RESOLVED")
        .map(|one| {
            let (comment, id) = (&one["comment"], number(&one["comment"], "id"));
            Comment {
                id: id.to_string(),
                author: Some(at(comment, "/author/displayName"))
                    .filter(|name| !name.is_empty())
                    .unwrap_or("someone".into()),
                at: number(comment, "createdDate"),
                path: Some(at(one, "/commentAnchor/path")).filter(|path| !path.is_empty()),
                line: one.pointer("/commentAnchor/line").and_then(Value::as_u64),
                body: text(comment, "text").trim().to_string(),
                url: format!("{page}/overview?commentId={id}"),
            }
        })
        .collect()
}

impl Server {
    /// A list, page after page, as far as `pages` go. `place` has a question already.
    fn all(&self, place: &str, pages: usize) -> Result<Vec<Value>> {
        let mut found = Vec::new();
        let mut from = 0;
        for _ in 0..pages {
            let page = self.0.get(&format!("{place}&start={from}"))?;
            found.extend(list(&page, "/values").cloned());
            match page.get("nextPageStart").and_then(Value::as_u64) {
                Some(next) if !flag(&page, "isLastPage") => from = next,
                _ => break,
            }
        }
        Ok(found)
    }

    fn whole(&self, slug: &str, number: u64) -> Result<Value> {
        self.0.get(&request_place(slug, number))
    }

    fn activities(&self, slug: &str, number: u64) -> Result<Vec<Value>> {
        self.all(&format!("{}/activities?limit=100", request_place(slug, number)), MOST_PAGES)
    }

    /// The builds other services reported for a commit, each by itself. A server that only counts
    /// them gives none here.
    fn builds(&self, commit: &str) -> Vec<Value> {
        self.all(&format!("/build-status/latest/commits/{}?limit=100", in_path(commit)), 1).unwrap_or_default()
    }

    /// How the builds of a commit stand together.
    fn checks(&self, commit: &str) -> Checks {
        // Counted by the server where it does that; else by the builds themselves.
        match self.0.get(&format!("/build-status/latest/commits/stats/{}", in_path(commit))) {
            Ok(counts) => counted(Checks {
                state: "",
                passed: number(&counts, "successful") as usize,
                failed: (number(&counts, "failed") + number(&counts, "cancelled")) as usize,
                pending: (number(&counts, "inProgress") + number(&counts, "unknown")) as usize,
            }),
            Err(_) => checks(&self.builds(commit)),
        }
    }
}

impl Api for Server {
    fn whose(&self) -> Result<(String, String)> {
        // Every answer to a known person names them in a header. This question is one anybody may ask.
        let answer = self.0.look("/api/latest/users?limit=1")?;
        if answer.body.is_none() {
            bail!("What answered at {} is not Bitbucket, or wants a sign-in in the browser first", self.0.url);
        }
        let said = answer.user.unwrap_or_default();
        let name = url::form_urlencoded::parse(said.replace('+', "%2B").as_bytes())
            .next()
            .map(|(name, _)| name.into_owned())
            .filter(|name| !name.is_empty() && name != "anonymous")
            .ok_or_else(|| anyhow!("Bitbucket did not accept the token: it does not say whose it is"))?;
        let found = self.0.get(&format!("/api/latest/users?limit=100&filter={}", in_path(&name)))?;
        let person = list(&found, "/values").find(|one| text(one, "name").eq_ignore_ascii_case(&name));
        let part =
            |key: &str, or: String| person.map(|one| text(one, key)).filter(|value| !value.is_empty()).unwrap_or(or);
        Ok((part("slug", name.to_lowercase()), part("displayName", name)))
    }

    fn request(&self, slug: &str, branch: &str) -> Result<Option<Request>> {
        let at_branch = in_path(&format!("refs/heads/{branch}"));
        let place = format!(
            "/api/latest/{}/pull-requests?direction=OUTGOING&at={at_branch}&state=ALL&order=NEWEST&limit=25",
            repository(slug)
        );
        let mut listed = self.all(&place, 1)?;
        // The branch may have been offered to another repository as well.
        listed.retain(is_own);
        let Some(item) = of_branch(listed) else { return Ok(None) };
        let held = match text(&item, "state").as_str() {
            // Without the word on conflicts the rest is still worth showing: it is then not known.
            "OPEN" => self.0.get(&format!("{}/merge", request_place(slug, number(&item, "id")))).unwrap_or_default(),
            _ => Value::Null,
        };
        Ok(Some(read_request(&item, self.checks(&at(&item, "/fromRef/latestCommit")), &held)))
    }

    fn open_requests(&self, slug: &str) -> Result<Vec<RequestBranch>> {
        let place = format!("/api/latest/{}/pull-requests?state=OPEN&order=NEWEST&limit=100", repository(slug));
        let mut found: Vec<RequestBranch> = self.all(&place, 1)?.iter().map(read_branch).collect();
        found.sort_by_key(|request| std::cmp::Reverse((request.updated_at, request.number)));
        Ok(found)
    }

    fn request_by_number(&self, slug: &str, number: u64) -> Result<RequestBranch> {
        Ok(read_branch(&self.whole(slug, number)?))
    }

    fn detail(&self, slug: &str, number: u64) -> Result<Detail> {
        Ok(read_detail(&self.whole(slug, number)?, &self.activities(slug, number)?))
    }

    fn create_request(&self, slug: &str, branch: &str, base: &str, title: &str, body: &str) -> Result<()> {
        let request = json!({
            "title": title,
            "description": body,
            "fromRef": { "id": format!("refs/heads/{branch}") },
            "toRef": { "id": format!("refs/heads/{base}") },
        });
        self.0.post(&format!("/api/latest/{}/pull-requests", repository(slug)), &request).map(drop)
    }

    fn comments(&self, slug: &str, number: u64) -> Result<Vec<Comment>> {
        let page = format!("{}/{}/pull-requests/{number}", self.0.url, repository(slug));
        Ok(read_comments(&self.activities(slug, number)?, &page))
    }

    fn reply(&self, slug: &str, number: u64, comment: u64, body: &str) -> Result<()> {
        let answer = json!({ "text": body, "parent": { "id": comment } });
        self.0.post(&format!("{}/comments", request_place(slug, number)), &answer).map(drop)
    }

    fn merge(&self, slug: &str, number: u64, squash: bool, delete_branch: bool) -> Result<()> {
        let request = self.whole(slug, number)?;
        let version = super::number(&request, "version");
        let mut wish = json!({ "version": version });
        if squash {
            wish["strategyId"] = json!("squash");
        }
        // Not squashed is left to what the repository is set to do.
        self.0.post(&format!("{}/merge?version={version}", request_place(slug, number)), &wish)?;
        if delete_branch && is_own(&request) {
            let branch = json!({ "name": at(&request, "/fromRef/id"), "dryRun": false });
            // It is merged: a branch that stays (someone holds it, or it is protected) does not undo that.
            if let Err(error) = self.0.delete(&format!("/branch-utils/latest/{}/branches", repository(slug)), &branch) {
                tracing::warn!("The branch of a merged request could not be deleted on Bitbucket: {error:#}");
            }
        }
        Ok(())
    }

    fn approval(&self, slug: &str, number: u64) -> Result<Approval> {
        let request = self.whole(slug, number)?;
        let gave: Vec<&Value> = list(&request, "/reviewers")
            .chain(list(&request, "/participants"))
            .filter(|one| flag(one, "approved") || text(one, "status") == "APPROVED")
            .collect();
        let me = |person: &str| person.eq_ignore_ascii_case(&self.0.me);
        let mine = gave.iter().any(|one| me(&at(one, "/user/slug")));
        Ok(Approval {
            by: gave.iter().map(|one| at(one, "/user/displayName")).collect(),
            mine,
            // Bitbucket does not let the author approve.
            can_approve: !mine && !me(&at(&request, "/author/user/slug")),
            can_take_back: mine,
        })
    }

    fn approve(&self, slug: &str, number: u64, approve: bool) -> Result<()> {
        let place = format!("{}/participants/{}", request_place(slug, number), in_path(&self.0.me));
        self.0.put(&place, &json!({ "status": if approve { "APPROVED" } else { "UNAPPROVED" } })).map(drop)
    }

    fn set_ready(&self, slug: &str, number: u64, ready: bool) -> Result<()> {
        let request = self.whole(slug, number)?;
        // What is left out here would be taken off the request, so all of it is sent back.
        let reviewers: Vec<Value> =
            list(&request, "/reviewers").map(|one| json!({ "user": { "name": at(one, "/user/name") } })).collect();
        let changed = json!({
            "version": super::number(&request, "version"),
            "title": text(&request, "title"),
            "description": text(&request, "description"),
            "reviewers": reviewers,
            "draft": !ready,
        });
        let now = self.0.put(&request_place(slug, number), &changed)?.body.unwrap_or_default();
        if flag(&now, "draft") == ready {
            bail!("This Bitbucket is too old to know drafts");
        }
        Ok(())
    }

    fn pipeline(&self, slug: &str, branch: &str, _request: Option<u64>) -> Result<Option<Pipeline>> {
        let tip = in_path(&format!("refs/heads/{branch}"));
        let place = format!("/api/latest/{}/commits?until={tip}&limit=1", repository(slug));
        // A branch that is not there yet has no commits, and that is an answer.
        let commit = match self.0.get(&place) {
            Ok(page) => at(&page, "/values/0/id"),
            Err(error) if error.to_string().contains("HTTP 404") => return Ok(None),
            Err(error) => return Err(error),
        };
        if commit.is_empty() {
            return Ok(None);
        }
        Ok(reported(&self.builds(&commit), &commit))
    }

    fn pipeline_act(&self, _slug: &str, _branch: &str, _what: &str, _id: &str) -> Result<()> {
        bail!("Bitbucket only shows these builds: open them where they run")
    }

    fn runs_pipelines(&self) -> bool {
        false
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn pull(state: &str) -> Value {
        let end = |branch: &str, key: &str| {
            json!({ "id": format!("refs/heads/{branch}"), "displayId": branch, "latestCommit": "abc",
                "repository": { "slug": "web", "project": { "key": key } } })
        };
        json!({ "id": 4, "version": 2, "title": "Limit logins", "description": "Five a minute.", "state": state, "draft": false,
            "createdDate": 1_794_000_000_000_u64, "updatedDate": 1_794_510_330_000_u64,
            "fromRef": end("fix/logins", "SHOP"), "toRef": end("main", "shop"),
            "author": { "user": { "displayName": "Bob Ray", "slug": "bob" } },
            "reviewers": [{ "user": { "displayName": "Ann Lee", "slug": "ann", "name": "ann" }, "status": "UNAPPROVED" }],
            "links": { "self": [{ "href": "https://bitbucket.acme.com/projects/SHOP/repos/web/pull-requests/4" }] } })
    }

    #[test]
    fn a_request_says_what_holds_it() {
        let ask = |item: &Value, held: Value| read_request(item, Checks::default(), &held);
        let mut item = pull("OPEN");
        let clean = json!({ "canMerge": true, "conflicted": false, "vetoes": [] });
        let request = ask(&item, clean.clone());
        assert_eq!((request.number, request.state, request.mergeable, request.review), (4, "open", Some(true), "none"));
        assert_eq!(ask(&item, json!({ "conflicted": true })).mergeable, Some(false));
        assert_eq!(ask(&item, Value::Null).mergeable, None);
        let veto = json!({ "conflicted": false, "vetoes": [{ "summaryMessage": "Requires 2 approvals" }] });
        assert_eq!(ask(&item, veto).review, "review_required");
        item["reviewers"][0]["status"] = json!("APPROVED");
        assert_eq!(ask(&item, clean.clone()).review, "approved");
        item["reviewers"][0]["status"] = json!("NEEDS_WORK");
        assert_eq!(ask(&item, clean).review, "changes_requested");
    }

    #[test]
    fn a_request_is_read_with_its_branches_and_a_fork_is_told_apart() {
        let mut item = pull("DECLINED");
        let read = read_branch(&item);
        assert_eq!((read.name.as_str(), read.state, read.own), ("PR #4", "closed", true));
        assert_eq!(
            (read.branch.as_str(), read.base.as_str(), read.updated_at),
            ("fix/logins", "main", 1_794_510_330_000)
        );
        item["fromRef"]["repository"]["project"]["key"] = json!("~cy");
        assert!(!read_branch(&item).own);
        assert_eq!(repository("~cy/web"), "projects/~cy/repos/web");
    }

    #[test]
    fn what_was_written_is_read_oldest_first_and_what_is_settled_is_left_out() {
        let said = |id: u64, text: &str, more: Value| {
            let mut comment = json!({ "id": id, "text": text, "createdDate": id, "author": { "displayName": "Ann Lee" }, "state": "OPEN" });
            comment.as_object_mut().unwrap().extend(more.as_object().unwrap().clone());
            comment
        };
        let line = json!({ "path": "src/login.ts", "line": 4 });
        let activities = [
            json!({ "action": "APPROVED", "createdDate": 30, "user": { "displayName": "Cy" } }),
            json!({ "action": "COMMENTED", "commentAction": "ADDED", "comment": said(9, "Settled", json!({ "threadResolved": true })), "commentAnchor": line }),
            json!({ "action": "COMMENTED", "commentAction": "ADDED", "comment": said(8, "Looks good", json!({})) }),
            json!({ "action": "COMMENTED", "commentAction": "ADDED", "commentAnchor": line,
                "comment": said(7, "Why five?", json!({ "comments": [said(12, "It is enough", json!({}))] })) }),
            json!({ "action": "OPENED" }),
        ];
        let open = read_comments(&activities, "https://b/pull-requests/4");
        assert_eq!(open.len(), 1);
        assert_eq!((open[0].id.as_str(), open[0].path.as_deref(), open[0].line), ("7", Some("src/login.ts"), Some(4)));
        assert_eq!(open[0].url, "https://b/pull-requests/4/overview?commentId=7");
        let whole = read_detail(&pull("OPEN"), &activities);
        let notes: Vec<_> = whole.notes.iter().map(|note| (note.body.as_str(), note.about.as_str())).collect();
        assert_eq!(
            notes,
            [
                ("Why five?", "src/login.ts"),
                ("Looks good", ""),
                ("Settled", "src/login.ts"),
                ("It is enough", "src/login.ts"),
                ("", "approved")
            ]
        );
    }
}
