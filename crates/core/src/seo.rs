//! Whether a search robot can read the pages a task serves.
//!
//! A task that works on a site changes how robots see it, and nobody looks:
//! a title goes missing, a page that used to arrive whole now builds itself in
//! the browser. This is the part of the Preview that looks. It works on the
//! task's own service on this computer, never on the published site, and it
//! asks no model: everything is read off the HTML of a page and off the answers
//! of the addresses the page names.
//!
//! One page is taken two ways (`page::Facts` is the reading of either):
//!
//! - **as the server sends it**: the core asks the task's service for the page
//!   itself, runs none of its scripts, and keeps the status, the redirects and
//!   the headers beside the HTML (`fetch`);
//! - **as it stands**: the document after its scripts ran, which the page
//!   script of the Preview writes out of the frame the user has open.
//!
//! From those come the findings of a page, each an error or a warning by one
//! table (`findings`), each with the file and line it was written in when that
//! is known (`source`).
//!
//! Setting the two readings against each other says what a robot that runs no
//! scripts does not get of the page (`without`).

pub mod dom;
pub mod fetch;
pub mod findings;
pub mod page;
pub mod source;
pub mod without;

/// A small site for the tests of this module: a server on a free port of this computer that
/// answers each request with what a function says.
#[cfg(test)]
pub(crate) mod testing {
    use std::io::{BufRead, BufReader, Write};
    use std::net::TcpListener;

    pub struct Request {
        pub method: String,
        /// The path with what follows the question mark.
        pub path: String,
        pub headers: Vec<(String, String)>,
        /// The port the site listens on, for an answer that names the site itself.
        pub port: u16,
    }

    impl Request {
        pub fn header(&self, name: &str) -> Option<&str> {
            self.headers.iter().find(|(known, _)| known.eq_ignore_ascii_case(name)).map(|(_, value)| value.as_str())
        }
    }

    pub struct Answer {
        status: u16,
        headers: Vec<(String, String)>,
        body: String,
    }

    impl Answer {
        pub fn status(status: u16) -> Answer {
            Answer { status, headers: Vec::new(), body: String::new() }
        }

        pub fn html(body: &str) -> Answer {
            Answer::status(200).with("Content-Type", "text/html; charset=utf-8").body(body)
        }

        pub fn redirect(status: u16, to: &str) -> Answer {
            Answer::status(status).with("Location", to)
        }

        pub fn with(mut self, name: &str, value: &str) -> Answer {
            self.headers.push((name.to_string(), value.to_string()));
            self
        }

        pub fn body(mut self, body: &str) -> Answer {
            self.body = body.to_string();
            self
        }
    }

    /// Starts the site and gives its port. It answers until the tests end.
    pub fn serve(answer: impl Fn(&Request) -> Answer + Send + 'static) -> u16 {
        let listener = TcpListener::bind(("127.0.0.1", 0)).unwrap();
        let port = listener.local_addr().unwrap().port();
        std::thread::spawn(move || {
            for stream in listener.incoming() {
                let Ok(mut stream) = stream else { continue };
                let mut lines = BufReader::new(stream.try_clone().unwrap()).lines();
                let first = lines.next().and_then(Result::ok).unwrap_or_default();
                let mut words = first.split_whitespace();
                let (method, path) = (words.next().unwrap_or_default(), words.next().unwrap_or_default());
                let headers = lines
                    .map_while(Result::ok)
                    .take_while(|line| !line.is_empty())
                    .filter_map(|line| {
                        line.split_once(':').map(|(name, value)| (name.trim().to_string(), value.trim().to_string()))
                    })
                    .collect();
                let request = Request { method: method.to_string(), path: path.to_string(), headers, port };
                let said = answer(&request);
                let mut head = format!("HTTP/1.1 {} Said\r\nConnection: close\r\n", said.status);
                for (name, value) in &said.headers {
                    head.push_str(&format!("{name}: {value}\r\n"));
                }
                head.push_str(&format!("Content-Length: {}\r\n\r\n", said.body.len()));
                // Asked with HEAD, a server says how long the body would be and sends none.
                let body = if request.method == "HEAD" { "" } else { said.body.as_str() };
                let _ = stream.write_all(format!("{head}{body}").as_bytes());
            }
        });
        port
    }
}
