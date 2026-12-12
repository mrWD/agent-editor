//! A service that speaks gRPC.
//!
//! Such a service answers nothing a description could be read from: it speaks
//! HTTP/2 alone, and what it takes and gives is protobuf, bytes that mean
//! nothing without the description they were written by. It is asked what it
//! offers by the reflection protocol of gRPC, which most servers can turn on:
//! the service names its services and gives the descriptions of their files.
//! Out of those come the same things a description of OpenAPI gives:
//!
//! - **the operations**: every method of every service, told by the name gRPC
//!   itself calls it by, `shop.Orders/ListOrders`.
//! - **a request to start from**: the message the method takes, as JSON, with
//!   the fields that are always sent standing empty.
//! - **what the task changed**: the methods and messages of two services
//!   compared, weighed the way two descriptions are (see `contract`).
//!
//! A request is written as JSON and sent as protobuf, and the answer comes
//! back the other way, both by the description the service gave. An answer of
//! gRPC says how it went in its own status, `OK` or `NOT_FOUND`, and that
//! stands where the status of HTTP stands for the others.
//!
//! A method that gives a stream is read up to a limit and shown as a list. One
//! that takes a stream is listed and cannot be sent yet. Files of `.proto` are
//! not read: a service that keeps reflection off is said to.

use super::contract::Change;
use super::spec::{Body, Operation};
use super::{Failed, Got, MAX_ANSWER, MAX_SPEC, SEND_PATIENCE};
use anyhow::{Result, anyhow, bail};
use axum::http::HeaderMap;
use axum::http::uri::PathAndQuery;
use prost::Message as _;
use prost::bytes::{Buf, BufMut, Bytes};
use prost_reflect::{
    DescriptorPool, DynamicMessage, EnumDescriptor, FieldDescriptor, Kind, MessageDescriptor, MethodDescriptor,
    SerializeOptions, Syntax,
};
use prost_types::FileDescriptorProto;
use serde_json::{Value, json};
use std::collections::{BTreeMap, BTreeSet};
use std::time::{Duration, Instant};
use tonic::Code;
use tonic::client::Grpc;
use tonic::codec::{Codec, DecodeBuf, Decoder, EncodeBuf, Encoder};
use tonic::metadata::{AsciiMetadataKey, AsciiMetadataValue};
use tonic::transport::{Channel, ClientTlsConfig, Endpoint};

/// The two names the reflection protocol goes by. The newer is asked first; many servers still
/// have only the older, and the two differ in nothing but the name.
const REFLECTIONS: [&str; 2] = ["grpc.reflection.v1", "grpc.reflection.v1alpha"];
/// The services a server has for its own upkeep: they are not what the project offers.
const OWN_SERVICES: [&str; 3] = ["grpc.reflection.", "grpc.health.", "grpc.channelz."];
/// How long an address may take to let a connection in.
const CONNECT_PATIENCE: Duration = Duration::from_secs(3);
/// How long a service may take over one question of reflection.
const REFLECT_PATIENCE: Duration = Duration::from_secs(10);
/// How long the first question may take, the one that tells whether gRPC is spoken at all. A
/// server of gRPC names its services at once. A server of something else may say nothing to a
/// client that speaks HTTP/2 to it, and the view is read anew whenever the files of a task change.
const FIRST_PATIENCE: Duration = Duration::from_secs(4);
/// How many files of descriptions are asked for. A service with more than this is not read whole.
const MOST_FILES: usize = 2000;
/// How many levels of messages inside messages a request to start from has, and how far a change
/// of a message is counted as a change of the method that takes or gives it.
const LEVELS: usize = 2;
/// How many messages of a stream are shown, and how long a stream is listened to. A stream may
/// never end: one that watches for changes ends when the client leaves.
const MOST_MESSAGES: usize = 200;
const STREAM_PATIENCE: Duration = Duration::from_secs(10);
/// One message longer than this is not read.
const MAX_MESSAGE: usize = 16 * 1024 * 1024;
/// How many differences are said, as for two descriptions.
const MOST_CHANGES: usize = 400;

// ----- the reflection protocol, as it is on the wire -----
//
// The protocol writes a question as one of several things, and so the answer. On the wire that is
// a message of which one field is set, which is how they are written here: with only the fields
// the core asks and reads. Nothing is generated from a `.proto`, so a build needs no `protoc`.

#[derive(Clone, PartialEq, prost::Message)]
struct Question {
    #[prost(string, optional, tag = "3")]
    file_by_filename: Option<String>,
    #[prost(string, optional, tag = "4")]
    file_containing_symbol: Option<String>,
    #[prost(string, optional, tag = "7")]
    list_services: Option<String>,
}

#[derive(Clone, PartialEq, prost::Message)]
struct Reply {
    #[prost(message, optional, tag = "4")]
    files: Option<Files>,
    #[prost(message, optional, tag = "6")]
    services: Option<Services>,
    #[prost(message, optional, tag = "7")]
    error: Option<Refusal>,
}

#[derive(Clone, PartialEq, prost::Message)]
struct Files {
    /// Each is a `FileDescriptorProto`, still as bytes.
    #[prost(bytes = "vec", repeated, tag = "1")]
    file_descriptor_proto: Vec<Vec<u8>>,
}

#[derive(Clone, PartialEq, prost::Message)]
struct Services {
    #[prost(message, repeated, tag = "1")]
    service: Vec<Named>,
}

#[derive(Clone, PartialEq, prost::Message)]
struct Named {
    #[prost(string, tag = "1")]
    name: String,
}

#[derive(Clone, PartialEq, prost::Message)]
struct Refusal {
    #[prost(string, tag = "2")]
    error_message: String,
}

// ----- one call -----

/// Messages go over the wire as the bytes they are: which message it is, is known only when the
/// service has said what it offers, so nothing can be written for one message in particular.
#[derive(Clone, Copy, Default)]
struct Raw;

impl Codec for Raw {
    type Encode = Bytes;
    type Decode = Bytes;
    type Encoder = Raw;
    type Decoder = Raw;

    fn encoder(&mut self) -> Raw {
        Raw
    }

    fn decoder(&mut self) -> Raw {
        Raw
    }
}

impl Encoder for Raw {
    type Item = Bytes;
    type Error = tonic::Status;

    fn encode(&mut self, item: Bytes, into: &mut EncodeBuf<'_>) -> Result<(), tonic::Status> {
        into.put(item);
        Ok(())
    }
}

impl Decoder for Raw {
    type Item = Bytes;
    type Error = tonic::Status;

    fn decode(&mut self, from: &mut DecodeBuf<'_>) -> Result<Option<Bytes>, tonic::Status> {
        Ok(Some(from.copy_to_bytes(from.remaining())))
    }
}

/// What goes with a call beside its message: the headers of the tab, as gRPC carries them.
type Metadata = Vec<(AsciiMetadataKey, AsciiMetadataValue)>;

/// The headers of a request as metadata. The ones HTTP/2 and gRPC write themselves are left out:
/// the tab says `Content-Type: application/json` of a body written as JSON, and it goes as protobuf.
fn metadata_of(headers: &[(String, String)]) -> Result<Metadata> {
    let mut made = Vec::new();
    for (name, value) in headers {
        let lower = name.to_ascii_lowercase();
        let own = ["content-type", "content-length", "accept", "host", "te", "user-agent", "connection"];
        if own.contains(&lower.as_str()) || lower.starts_with("grpc-") {
            continue;
        }
        if lower.ends_with("-bin") {
            bail!("{name} is metadata in bytes, and that cannot be sent from here yet");
        }
        let key = AsciiMetadataKey::from_bytes(lower.as_bytes())
            .map_err(|_| anyhow!("\"{name}\" is not a name metadata of gRPC can have"))?;
        let value = AsciiMetadataValue::try_from(value.as_str())
            .map_err(|_| anyhow!("The value of {name} has signs metadata of gRPC cannot carry"))?;
        made.push((key, value));
    }
    Ok(made)
}

/// How much of an answer is read, and for how long.
struct Limits {
    messages: usize,
    bytes: usize,
    patience: Duration,
    /// Whether what came in time is kept when the time runs out: a stream that goes on is cut,
    /// an answer that never comes is a failure.
    cut_when_late: bool,
}

/// What came back to one call.
#[derive(Default)]
struct Came {
    /// The headers of the answer, and what followed its messages.
    headers: Vec<(String, String)>,
    messages: Vec<Bytes>,
    /// The status the call ended with. `None` when it was left before its end.
    status: Option<(Code, String)>,
    /// Why it was left: there were more messages than are read ("count"), more bytes ("size"),
    /// or it went on for longer than it is listened to ("time").
    cut: Option<&'static str>,
}

/// Why a call got no answer of gRPC.
#[derive(Debug)]
enum Lost {
    /// Nothing came in the time given.
    Late,
    /// Something answered, and not in gRPC.
    NotGrpc,
    /// The connection failed, or the answer broke off.
    Broke(String),
}

/// Whether an answer says of itself that it is gRPC. A server of plain HTTP/2 answers a path it
/// does not know with a 404, which a client of gRPC reads as "no such method": the two are told
/// apart by this.
fn is_grpc(headers: &HeaderMap) -> bool {
    headers.get("content-type").is_some_and(|kind| kind.as_bytes().starts_with(b"application/grpc"))
}

fn listed(headers: &HeaderMap) -> Vec<(String, String)> {
    headers
        .iter()
        .map(|(name, value)| (name.as_str().to_string(), String::from_utf8_lossy(value.as_bytes()).into_owned()))
        .collect()
}

/// Opens a connection to a service. `Err` when nothing lets one in.
async fn open(origin: &str) -> Result<Grpc<Channel>, String> {
    let mut endpoint = Endpoint::from_shared(origin.to_string()).map_err(|why| why.to_string())?;
    // Only a base that runs somewhere else is asked over TLS: a task's own service is on this computer.
    if origin.starts_with("https://") {
        endpoint = endpoint.tls_config(ClientTlsConfig::new().with_webpki_roots()).map_err(|why| why.to_string())?;
    }
    let channel = endpoint.connect_timeout(CONNECT_PATIENCE).connect().await.map_err(|why| why.to_string())?;
    Ok(Grpc::new(channel).max_decoding_message_size(MAX_MESSAGE))
}

/// Sends one message to a method and reads what comes back, up to the limits. A method that
/// gives one message and one that gives a stream are the same on the wire: messages, then a status.
async fn exchange(
    grpc: &mut Grpc<Channel>,
    path: &str,
    metadata: &Metadata,
    message: Bytes,
    limits: &Limits,
) -> Result<Came, Lost> {
    let path = PathAndQuery::try_from(path).map_err(|why| Lost::Broke(why.to_string()))?;
    let mut request = tonic::Request::new(message);
    for (name, value) in metadata {
        request.metadata_mut().append(name.clone(), value.clone());
    }
    // The service is told how long it has, as a client of gRPC tells it.
    request.set_timeout(SEND_PATIENCE.max(limits.patience));
    let until = tokio::time::Instant::now() + limits.patience;
    grpc.ready().await.map_err(|why| Lost::Broke(why.to_string()))?;
    let opened = match tokio::time::timeout_at(until, grpc.server_streaming(request, path, Raw)).await {
        Ok(opened) => opened,
        Err(_) => return Err(Lost::Late),
    };
    let mut came = Came::default();
    let mut stream = match opened {
        Ok(answer) => {
            let (metadata, stream, _) = answer.into_parts();
            let headers = metadata.into_headers();
            if !is_grpc(&headers) {
                return Err(Lost::NotGrpc);
            }
            came.headers = listed(&headers);
            stream
        }
        // The whole answer is in its headers: a status and no message.
        Err(status) if is_grpc(status.metadata().as_ref()) => {
            came.headers = listed(status.metadata().as_ref());
            came.status = Some((status.code(), status.message().to_string()));
            return Ok(came);
        }
        Err(status) => return Err(Lost::Broke(status.message().to_string())),
    };
    let mut size = 0;
    loop {
        let next = match tokio::time::timeout_at(until, stream.message()).await {
            Ok(next) => next,
            Err(_) if limits.cut_when_late => {
                came.cut = Some("time");
                return Ok(came);
            }
            Err(_) => return Err(Lost::Late),
        };
        match next {
            Ok(Some(one)) => {
                if came.messages.len() >= limits.messages {
                    came.cut = Some("count");
                    return Ok(came);
                }
                if size + one.len() > limits.bytes {
                    came.cut = Some("size");
                    return Ok(came);
                }
                size += one.len();
                came.messages.push(one);
            }
            Ok(None) => {
                if let Ok(Some(trailers)) = stream.trailers().await {
                    came.headers.extend(listed(trailers.as_ref()));
                }
                came.status = Some((Code::Ok, String::new()));
                return Ok(came);
            }
            // The client's own word for a connection that broke or a message it would not read,
            // and not a status the service gave.
            Err(status)
                if std::error::Error::source(&status).is_some()
                    || status.message().starts_with("Error, decoded message length too large") =>
            {
                return Err(Lost::Broke(status.message().to_string()));
            }
            Err(status) => {
                came.headers.extend(listed(status.metadata().as_ref()));
                came.status = Some((status.code(), status.message().to_string()));
                return Ok(came);
            }
        }
    }
}

/// The name a status of gRPC goes by, as the specification of gRPC writes it.
pub fn code_name(code: Code) -> &'static str {
    match code {
        Code::Ok => "OK",
        Code::Cancelled => "CANCELLED",
        Code::Unknown => "UNKNOWN",
        Code::InvalidArgument => "INVALID_ARGUMENT",
        Code::DeadlineExceeded => "DEADLINE_EXCEEDED",
        Code::NotFound => "NOT_FOUND",
        Code::AlreadyExists => "ALREADY_EXISTS",
        Code::PermissionDenied => "PERMISSION_DENIED",
        Code::ResourceExhausted => "RESOURCE_EXHAUSTED",
        Code::FailedPrecondition => "FAILED_PRECONDITION",
        Code::Aborted => "ABORTED",
        Code::OutOfRange => "OUT_OF_RANGE",
        Code::Unimplemented => "UNIMPLEMENTED",
        Code::Internal => "INTERNAL",
        Code::Unavailable => "UNAVAILABLE",
        Code::DataLoss => "DATA_LOSS",
        Code::Unauthenticated => "UNAUTHENTICATED",
    }
}

// ----- asking a service what it offers -----

/// Why a question of reflection got no answer.
enum Unheard {
    /// The service speaks gRPC and did not answer the question. With what it said.
    Refused(String),
    /// Nothing at the address speaks gRPC.
    Lost,
}

/// Asks one question of reflection, under one of the names the protocol goes by.
async fn ask(
    grpc: &mut Grpc<Channel>,
    metadata: &Metadata,
    reflection: &str,
    question: Question,
    patience: Duration,
) -> Result<Reply, Unheard> {
    let path = format!("/{reflection}.ServerReflection/ServerReflectionInfo");
    // The answer is one message. A server ends the call after it, as the question ended; one
    // that keeps the call open has still answered.
    let limits = Limits { messages: 1, bytes: MAX_SPEC as usize, patience, cut_when_late: true };
    let message = Bytes::from(question.encode_to_vec());
    let came = exchange(grpc, &path, metadata, message, &limits).await.map_err(|_| Unheard::Lost)?;
    match (&came.status, came.messages.first()) {
        (Some((Code::Ok, _)), Some(bytes)) | (None, Some(bytes)) => {
            let reply = Reply::decode(bytes.clone()).map_err(|why| Unheard::Refused(why.to_string()))?;
            match &reply.error {
                Some(refusal) => Err(Unheard::Refused(refusal.error_message.clone())),
                None => Ok(reply),
            }
        }
        (Some((Code::Ok, _)), None) | (None, None) => Err(Unheard::Refused("it gave no answer".into())),
        (Some((code, said)), _) if said.is_empty() => Err(Unheard::Refused(code_name(*code).into())),
        (Some((code, said)), _) => Err(Unheard::Refused(format!("{}: {said}", code_name(*code)))),
    }
}

fn own_service(name: &str) -> bool {
    OWN_SERVICES.iter().any(|own| name.starts_with(own))
}

/// The name of every service a file describes, with its package before it.
fn services_in(file: &FileDescriptorProto) -> impl Iterator<Item = String> + '_ {
    file.service.iter().map(|service| match file.package() {
        "" => service.name().to_string(),
        package => format!("{package}.{}", service.name()),
    })
}

/// Asks for the files that describe some services, and for every file those lean on, and puts
/// them together. A server gives the file a service is in; whether it gives the ones that file
/// imports along with it differs from server to server, so those are asked for by name.
async fn gather(
    grpc: &mut Grpc<Channel>,
    metadata: &Metadata,
    reflection: &str,
    services: &[String],
) -> Result<DescriptorPool, Unheard> {
    // The types of protobuf itself, such as `Timestamp`, are known already.
    let mut pool = DescriptorPool::global();
    let mut files: BTreeMap<String, FileDescriptorProto> = BTreeMap::new();
    let mut asked: BTreeSet<String> = BTreeSet::new();
    let mut wanted: Vec<Question> = Vec::new();
    for service in services {
        // One file often describes several services: it is asked for once.
        if !files.values().any(|file| services_in(file).any(|known| known == *service)) {
            wanted.push(Question { file_containing_symbol: Some(service.clone()), ..Default::default() });
        }
        while let Some(question) = wanted.pop() {
            let reply = ask(grpc, metadata, reflection, question, REFLECT_PATIENCE).await?;
            for bytes in reply.files.map(|files| files.file_descriptor_proto).unwrap_or_default() {
                let file = FileDescriptorProto::decode(bytes.as_slice())
                    .map_err(|why| Unheard::Refused(format!("a file it gave is not a description: {why}")))?;
                if files.contains_key(file.name()) {
                    continue;
                }
                for needed in &file.dependency {
                    if pool.get_file_by_name(needed).is_none() && asked.insert(needed.clone()) {
                        wanted.push(Question { file_by_filename: Some(needed.clone()), ..Default::default() });
                    }
                }
                asked.insert(file.name().to_string());
                files.insert(file.name().to_string(), file);
            }
            if files.len() > MOST_FILES {
                return Err(Unheard::Refused(format!("it is described in more than {MOST_FILES} files")));
            }
        }
    }
    pool.add_file_descriptor_protos(files.into_values())
        .map_err(|why| Unheard::Refused(format!("the files it gave do not fit together: {why}")))?;
    Ok(pool)
}

/// What a service of gRPC offers, as its reflection gave it.
#[derive(Debug, Clone)]
pub struct Offered {
    /// Every file that describes a service of the project, and what those files lean on.
    pub pool: DescriptorPool,
    /// The name of the reflection protocol the service answered to.
    pub reflection: &'static str,
}

/// What one address answered when asked what it offers in gRPC.
pub(super) enum Found {
    Offered(Offered),
    /// gRPC is spoken at the address, and the question of reflection was not answered: reflection
    /// is something a server turns on. With what the service said.
    Mute(String),
    Nothing,
}

async fn offered_by(origin: &str, headers: &[(String, String)]) -> Found {
    let Ok(mut grpc) = open(origin).await else { return Found::Nothing };
    // A header that cannot go as metadata is left at home when asking what is offered.
    let metadata = metadata_of(headers).unwrap_or_default();
    let mut refused: Option<String> = None;
    for reflection in REFLECTIONS {
        let listing = Question { list_services: Some(String::new()), ..Default::default() };
        let named = match ask(&mut grpc, &metadata, reflection, listing, FIRST_PATIENCE).await {
            Ok(reply) => reply.services.map(|all| all.service).unwrap_or_default(),
            Err(Unheard::Refused(why)) => {
                refused.get_or_insert(why);
                continue;
            }
            Err(Unheard::Lost) => return Found::Nothing,
        };
        let services: Vec<String> = named.into_iter().map(|one| one.name).filter(|name| !own_service(name)).collect();
        return match gather(&mut grpc, &metadata, reflection, &services).await {
            Ok(pool) => Found::Offered(Offered { pool, reflection }),
            Err(Unheard::Refused(why)) => Found::Mute(why),
            Err(Unheard::Lost) => Found::Nothing,
        };
    }
    Found::Mute(refused.unwrap_or_default())
}

/// Waits for something of gRPC from code that is not async: the commands of the API view run on
/// the threads the core keeps for work that waits.
fn wait<F: Future>(work: F) -> Result<F::Output> {
    let runtime = tokio::runtime::Handle::try_current()
        .map_err(|_| anyhow!("gRPC can be asked only from a command of the core, and this is none"))?;
    Ok(runtime.block_on(work))
}

/// Asks a running service what it offers in gRPC, with the headers kept for the project.
pub(super) fn from_service(origin: &str, headers: &[(String, String)]) -> Found {
    wait(offered_by(origin, headers)).unwrap_or(Found::Nothing)
}

// ----- the operations -----

/// How a method takes and gives its messages: one and one ("unary"), a stream given ("server"),
/// a stream taken ("client"), or both.
fn way(method: &MethodDescriptor) -> &'static str {
    match (method.is_client_streaming(), method.is_server_streaming()) {
        (false, false) => "unary",
        (false, true) => "server",
        (true, false) => "client",
        (true, true) => "both",
    }
}

/// The name gRPC calls a method by: its service, a stroke and its name.
fn id_of(method: &MethodDescriptor) -> String {
    format!("{}/{}", method.parent_service().full_name(), method.name())
}

/// The methods of the services a project offers, in the order they are written.
fn methods(pool: &DescriptorPool) -> impl Iterator<Item = MethodDescriptor> + '_ {
    pool.services().filter(|service| !own_service(service.full_name())).flat_map(|service| {
        let methods: Vec<MethodDescriptor> = service.methods().collect();
        methods
    })
}

fn deprecated(method: &MethodDescriptor) -> bool {
    method.method_descriptor_proto().options.as_ref().is_some_and(|options| options.deprecated())
}

/// A value a field starts with in a request, as JSON: an empty one, for the user to fill. `None`
/// for a field that is better left out. `level` is how many messages down the field is.
fn empty(field: &FieldDescriptor, level: usize) -> Option<String> {
    if field.is_map() {
        return Some("{}".into());
    }
    if field.is_list() {
        return Some("[]".into());
    }
    let text = |value: &str| json!(value).to_string();
    Some(match field.kind() {
        Kind::Bool => "false".into(),
        Kind::String | Kind::Bytes => text(""),
        Kind::Enum(of) => text(of.default_value().name()),
        // The types of protobuf itself are written in JSON in ways of their own.
        Kind::Message(of) => match of.full_name() {
            "google.protobuf.Timestamp" => text("1970-01-01T00:00:00Z"),
            "google.protobuf.Duration" => text("0s"),
            "google.protobuf.FieldMask" => text(""),
            "google.protobuf.Struct" | "google.protobuf.Empty" => "{}".into(),
            "google.protobuf.ListValue" => "[]".into(),
            name if name.starts_with("google.protobuf.") => return None,
            _ if level < LEVELS => filled(&of, level + 1),
            // A message that holds itself ends here.
            _ => return None,
        },
        _ => "0".into(),
    })
}

/// The fields of a message a request starts with, as JSON laid out. protobuf has no field that
/// must be given, so the ones that are always sent stand in for those: a field that is one of
/// several, or that is marked as one that may be left out, is left for the user to write.
///
/// The fields stand in the order the message has them, which is the order its author reads them
/// in: the text is written here and not made of a `Value`, which would put them by the alphabet.
fn filled(message: &MessageDescriptor, level: usize) -> String {
    // The older syntax marks every field: only the ones it calls required, and lists, are always sent.
    let marked = message.parent_file().syntax() == Syntax::Proto2;
    let mut lines: Vec<String> = Vec::new();
    for field in message.fields() {
        let left_out = field.containing_oneof().is_some()
            || (marked && !field.is_required() && !field.is_list() && !field.is_map());
        if left_out {
            continue;
        }
        if let Some(value) = empty(&field, level) {
            lines.push(format!("{}{}: {value}", "  ".repeat(level + 1), json!(field.json_name())));
        }
    }
    match lines.is_empty() {
        true => "{}".into(),
        false => format!("{{\n{}\n{}}}", lines.join(",\n"), "  ".repeat(level)),
    }
}

/// A request to start from: the message a method takes, as JSON laid out.
pub fn start(message: &MessageDescriptor) -> String {
    filled(message, 0)
}

/// Every method of the services a project offers, as an operation. All go by `POST`, as gRPC
/// sends them, each to the path of its own name.
pub fn operations(pool: &DescriptorPool) -> Vec<Operation> {
    methods(pool)
        .map(|method| {
            let (takes, gives) = (method.input(), method.output());
            let stream = |is: bool, name: &str| if is { format!("a stream of {name}") } else { name.to_string() };
            Operation {
                id: id_of(&method),
                method: "POST".into(),
                path: format!("/{}", id_of(&method)),
                summary: format!(
                    "Takes {} and gives {}.",
                    stream(method.is_client_streaming(), takes.full_name()),
                    stream(method.is_server_streaming(), gives.full_name())
                ),
                tags: Vec::new(),
                deprecated: deprecated(&method),
                parameters: Vec::new(),
                body: Some(Body {
                    // What the user writes, and not what goes over the wire.
                    kind: "application/json".into(),
                    required: true,
                    example: start(&takes),
                }),
                responses: Vec::new(),
                change: None,
                graphql: None,
                grpc: Some(way(&method)),
            }
        })
        .collect()
}

// ----- JSON to a message, and back -----

/// The message a body written as JSON stands for. An empty body is a message with nothing set.
pub fn message_of(descriptor: &MessageDescriptor, body: &str) -> Result<DynamicMessage> {
    let text = if body.trim().is_empty() { "{}" } else { body };
    let mut reader = serde_json::Deserializer::from_str(text);
    DynamicMessage::deserialize(descriptor.clone(), &mut reader)
        .and_then(|made| reader.end().map(|()| made))
        .map_err(|why| anyhow!("The body is not a {} written as JSON: {why}", descriptor.full_name()))
}

/// A message as JSON, the way protobuf itself writes one, with its fields in the order the
/// message has them. A field with nothing in it is written too: an answer of `{}` would not say
/// what the answer could have had.
pub fn json_of(message: &DynamicMessage) -> Result<String> {
    let options = SerializeOptions::new().skip_default_fields(false);
    let mut text = Vec::new();
    message
        .serialize_with_options(&mut serde_json::Serializer::new(&mut text), &options)
        .map_err(|why| anyhow!("{why}"))?;
    Ok(String::from_utf8(text)?)
}

// ----- sending a request -----

/// What an answer of gRPC says of itself, beside what the answer of any service says.
pub(super) struct Said {
    /// The status as gRPC names it, `NOT_FOUND`. `None` for a stream that was left before its end.
    pub code: Option<&'static str>,
    /// What the service said of a status that is not `OK`.
    pub message: String,
    /// Whether the method gives a stream, and how many messages of it were read.
    pub stream: bool,
    pub messages: usize,
    /// Why a stream was left: "count", "size" or "time".
    pub cut: Option<&'static str>,
    /// How many bytes the messages were as they came, in protobuf.
    pub size: usize,
}

impl Said {
    pub fn shown(&self) -> Value {
        json!({
            "code": self.code, "message": self.message, "stream": self.stream,
            "messages": self.messages, "cut": self.cut,
            // For how many seconds a stream is listened to: what "time" in `cut` means.
            "listened": STREAM_PATIENCE.as_secs()
        })
    }
}

/// A request that is ready to go: the connection is open, the service has said what the method
/// takes, and the body is a message of that. Sent many times, it is made once.
pub(super) struct Ready {
    grpc: Grpc<Channel>,
    path: String,
    message: Bytes,
    gives: MessageDescriptor,
    stream: bool,
}

const NO_STREAM: &str = "takes a stream of messages, and a stream cannot be sent from here yet";

async fn made_ready(
    origin: &str,
    authority: &str,
    path: &str,
    body: &str,
    headers: &[(String, String)],
) -> Result<Ready> {
    let named = path.strip_prefix('/').and_then(|rest| rest.split_once('/'));
    let Some((service, name)) = named.filter(|(service, name)| !service.is_empty() && !name.is_empty()) else {
        bail!("A request of gRPC goes to the path of a method, such as /shop.Orders/ListOrders");
    };
    let metadata = metadata_of(headers)?;
    let mut grpc = open(origin).await.map_err(|_| anyhow!("{}", Failed::Silent.worded(authority, CONNECT_PATIENCE)))?;
    // The service is asked again what the method takes: it may have been started anew since the list was made.
    let mut pool: Option<DescriptorPool> = None;
    let mut refused = String::new();
    for reflection in REFLECTIONS {
        match gather(&mut grpc, &metadata, reflection, &[service.to_string()]).await {
            Ok(found) => {
                pool = Some(found);
                break;
            }
            Err(Unheard::Refused(why)) if refused.is_empty() => refused = why,
            Err(Unheard::Refused(_)) => {}
            Err(Unheard::Lost) => bail!("The service at {authority} did not answer in gRPC"),
        }
    }
    let Some(pool) = pool else {
        bail!(
            "The service at {authority} did not say what {service} takes ({refused}), so the body cannot be sent as a message"
        );
    };
    let method = pool
        .get_service_by_name(service)
        .and_then(|found| found.methods().find(|method| method.name() == name))
        .ok_or_else(|| anyhow!("The service at {authority} has no method {service}/{name}"))?;
    if method.is_client_streaming() {
        bail!("{service}/{name} {NO_STREAM}");
    }
    let message = message_of(&method.input(), body)?;
    Ok(Ready {
        grpc,
        path: path.to_string(),
        message: Bytes::from(message.encode_to_vec()),
        gives: method.output(),
        stream: method.is_server_streaming(),
    })
}

/// Makes a request ready: `path` is the method, `/shop.Orders/ListOrders`, and `body` the message
/// it takes, as JSON. `authority` is the address as it is said to the user.
pub(super) fn ready(
    origin: &str,
    authority: &str,
    path: &str,
    body: &str,
    headers: &[(String, String)],
) -> Result<Ready> {
    wait(made_ready(origin, authority, path, body, headers))?
}

impl Ready {
    /// Sends the request once. The time is from the message sent to the last message read; the
    /// connection was opened before, as it is for a client that has asked the service before.
    pub fn call(&mut self, headers: &[(String, String)]) -> Result<Got, Failed> {
        let metadata = metadata_of(headers).map_err(|why| Failed::Other(why.to_string()))?;
        let limits = match self.stream {
            true => Limits {
                messages: MOST_MESSAGES,
                bytes: MAX_ANSWER as usize,
                patience: STREAM_PATIENCE,
                cut_when_late: true,
            },
            false => Limits { messages: 1, bytes: MAX_MESSAGE, patience: SEND_PATIENCE, cut_when_late: false },
        };
        let started = Instant::now();
        let went = wait(exchange(&mut self.grpc, &self.path, &metadata, self.message.clone(), &limits))
            .map_err(|why| Failed::Other(why.to_string()))?;
        let took = started.elapsed();
        let came = went.map_err(|lost| match lost {
            Lost::Late => Failed::Late,
            Lost::NotGrpc => Failed::Other("The service answered, and not in gRPC".into()),
            Lost::Broke(why) => Failed::Other(format!("The request got no answer: {why}")),
        })?;

        let mut read: Vec<String> = Vec::new();
        for bytes in &came.messages {
            let message = DynamicMessage::decode(self.gives.clone(), bytes.clone())
                .map_err(|why| Failed::Other(format!("The answer is not a {}: {why}", self.gives.full_name())))?;
            read.push(
                json_of(&message)
                    .map_err(|why| Failed::Other(format!("The answer cannot be written as JSON: {why}")))?,
            );
        }
        let mut cut = came.cut;
        let most = MAX_ANSWER as usize;
        let mut cut_short = false;
        // A stream is shown as a list of its messages; an answer of one message as the message.
        let (text, messages) = match self.stream {
            true => {
                // As JSON the messages are longer than they came: the list ends where no more is shown.
                let mut shown: Vec<String> = Vec::new();
                let mut length = 2;
                for one in read {
                    if length + one.len() + 1 > most {
                        cut = cut.or(Some("size"));
                        break;
                    }
                    length += one.len() + 1;
                    shown.push(one);
                }
                (format!("[{}]", shown.join(",")), shown.len())
            }
            false => {
                let mut whole = read.into_iter().next().unwrap_or_default();
                if whole.len() > most {
                    let end = (0..=most).rev().find(|at| whole.is_char_boundary(*at)).unwrap_or(0);
                    whole.truncate(end);
                    cut_short = true;
                }
                (whole, came.messages.len())
            }
        };
        // A stream that was left before its end has no status: it was the core that left.
        let status = came.status;
        let said = Said {
            code: status.as_ref().map(|(code, _)| code_name(*code)),
            message: status.as_ref().map(|(_, said)| said.clone()).unwrap_or_default(),
            stream: self.stream,
            messages,
            cut,
            size: came.messages.iter().map(Bytes::len).sum(),
        };
        Ok(Got {
            status: status.as_ref().map_or(0, |(code, _)| *code as i32 as u16),
            reason: said.code.unwrap_or_default(),
            headers: came.headers,
            bytes: text.into_bytes(),
            cut: cut.is_some() || cut_short,
            took,
            grpc: Some(said),
        })
    }
}

// ----- what a task changes in what a service offers -----

/// What two services offer, compared.
#[derive(Debug, Default)]
pub struct Compared {
    /// Every difference, the heaviest first. One of a method is under its name,
    /// `shop.Orders/ListOrders`; one of a message is under the message's, `message shop.Order`,
    /// and is said once however many methods take or give it.
    pub changes: Vec<Change>,
    /// By method: the messages and enums that changed among what it takes and what it gives.
    pub touches: BTreeMap<String, Vec<String>>,
}

/// What a field holds, as a `.proto` writes it: `repeated shop.Order`, `map<string, int32>`.
fn written(field: &FieldDescriptor) -> String {
    fn kind(kind: &Kind) -> String {
        match kind {
            Kind::Message(of) => of.full_name().to_string(),
            Kind::Enum(of) => of.full_name().to_string(),
            other => format!("{other:?}").to_lowercase(),
        }
    }
    if field.is_map()
        && let Kind::Message(entry) = field.kind()
    {
        return format!(
            "map<{}, {}>",
            kind(&entry.map_entry_key_field().kind()),
            kind(&entry.map_entry_value_field().kind())
        );
    }
    match field.is_list() {
        true => format!("repeated {}", kind(&field.kind())),
        false => kind(&field.kind()),
    }
}

/// What changed in one message that both services have. A client sends and reads a field by its
/// number, so a field that keeps its name and moves to another number is another field to it.
fn message_changes(was: &MessageDescriptor, now: &MessageDescriptor, say: &mut dyn FnMut(&'static str, String)) {
    for before in was.fields() {
        let name = before.name();
        match now.get_field_by_name(name) {
            // What a client sends there is no longer read, and what it reads there is no longer given.
            None => say("breaking", format!("`{name}` is gone")),
            Some(field) if field.number() != before.number() => {
                say("breaking", format!("`{name}` is now the field {} (it was {})", field.number(), before.number()))
            }
            Some(field) if written(&field) != written(&before) => {
                say("breaking", format!("`{name}` is now `{}` (it was `{}`)", written(&field), written(&before)))
            }
            Some(_) => {}
        }
    }
    for field in now.fields().filter(|field| was.get_field_by_name(field.name()).is_none()) {
        // protobuf has no field that must be sent: a client that does not know a field leaves it out.
        say("safe", format!("`{}` is new", field.name()));
    }
}

fn enum_changes(was: &EnumDescriptor, now: &EnumDescriptor, say: &mut dyn FnMut(&'static str, String)) {
    for before in was.values() {
        match now.get_value_by_name(before.name()) {
            None => say("breaking", format!("It no longer has the value `{}`", before.name())),
            Some(value) if value.number() != before.number() => say(
                "breaking",
                format!("`{}` is now the number {} (it was {})", before.name(), value.number(), before.number()),
            ),
            Some(_) => {}
        }
    }
    // A new value may come back to a client that never saw it.
    for value in now.values().filter(|value| was.get_value_by_name(value.name()).is_none()) {
        say("careful", format!("It can now be `{}`", value.name()));
    }
}

/// The messages and enums a method has to do with, by name: what it takes and what it gives, as
/// far down as a request to start from goes and one step on.
fn reach(method: &MethodDescriptor) -> BTreeSet<String> {
    let mut seen = BTreeSet::new();
    let mut level = vec![method.input(), method.output()];
    for _ in 0..=LEVELS + 1 {
        let mut next = Vec::new();
        for message in level {
            if !seen.insert(message.full_name().to_string()) {
                continue;
            }
            for field in message.fields() {
                // The value of a map is one level down, inside the entry protobuf makes for it.
                let kind = match field.kind() {
                    Kind::Message(entry) if field.is_map() => entry.map_entry_value_field().kind(),
                    other => other,
                };
                match kind {
                    Kind::Message(of) => next.push(of),
                    Kind::Enum(of) => {
                        seen.insert(of.full_name().to_string());
                    }
                    _ => {}
                }
            }
        }
        level = next;
    }
    seen
}

/// Every difference between what the service of the base offers and what the one of the branch does.
pub fn compare(base: &DescriptorPool, branch: &DescriptorPool) -> Compared {
    let mut changes: Vec<Change> = Vec::new();
    let mut push = |operation: &str, said: Vec<(&'static str, String)>| {
        changes.extend(said.into_iter().map(|(level, text)| Change { operation: operation.to_string(), level, text }));
    };
    let now: BTreeMap<String, MethodDescriptor> = methods(branch).map(|method| (id_of(&method), method)).collect();
    let was: BTreeMap<String, MethodDescriptor> = methods(base).map(|method| (id_of(&method), method)).collect();

    for (id, before) in &was {
        let mut said = Vec::new();
        match now.get(id) {
            None => said.push(("breaking", "It is gone".to_string())),
            Some(method) => {
                if !deprecated(before) && deprecated(method) {
                    said.push(("careful", "It is marked as deprecated".to_string()));
                }
                for (verb, before, after, was_stream, is_stream) in [
                    (
                        "takes",
                        before.input(),
                        method.input(),
                        before.is_client_streaming(),
                        method.is_client_streaming(),
                    ),
                    (
                        "gives",
                        before.output(),
                        method.output(),
                        before.is_server_streaming(),
                        method.is_server_streaming(),
                    ),
                ] {
                    if before.full_name() != after.full_name() {
                        let text = format!("It now {verb} `{}` (it was `{}`)", after.full_name(), before.full_name());
                        said.push(("breaking", text));
                    }
                    if was_stream != is_stream {
                        let text = match is_stream {
                            true => format!("It now {verb} a stream"),
                            false => format!("It no longer {verb} a stream"),
                        };
                        said.push(("breaking", text));
                    }
                }
            }
        }
        push(id, said);
    }
    for id in now.keys().filter(|id| !was.contains_key(*id)) {
        push(id, vec![("safe", "It is new".to_string())]);
    }

    // The messages and enums the methods of the base took and gave. One that is new is said where it is used.
    let within: BTreeSet<String> = was.values().flat_map(reach).collect();
    let mut changed: BTreeMap<String, String> = BTreeMap::new();
    for name in &within {
        let mut said = Vec::new();
        let label = if let Some(before) = base.get_message_by_name(name) {
            match branch.get_message_by_name(name) {
                None => said.push(("breaking", "It is gone".to_string())),
                Some(after) => message_changes(&before, &after, &mut |level, text| said.push((level, text))),
            }
            format!("message {name}")
        } else if let Some(before) = base.get_enum_by_name(name) {
            match branch.get_enum_by_name(name) {
                None => said.push(("breaking", "It is gone".to_string())),
                Some(after) => enum_changes(&before, &after, &mut |level, text| said.push((level, text))),
            }
            format!("enum {name}")
        } else {
            continue;
        };
        if !said.is_empty() {
            changed.insert(name.clone(), label.clone());
            push(&label, said);
        }
    }

    let mut touches = BTreeMap::new();
    for (id, method) in &now {
        let within = reach(method);
        // A method of the base is told of what is gone from under it, too.
        let before = was.get(id).map(reach).unwrap_or_default();
        let mine: Vec<String> = changed
            .iter()
            .filter(|(name, _)| within.contains(*name) || before.contains(*name))
            .map(|(_, label)| label.clone())
            .collect();
        if !mine.is_empty() {
            touches.insert(id.clone(), mine);
        }
    }

    let weight = |level: &str| match level {
        "breaking" => 0,
        "careful" => 1,
        _ => 2,
    };
    changes.sort_by_key(|change| weight(change.level));
    changes.truncate(MOST_CHANGES);
    Compared { changes, touches }
}

#[cfg(test)]
mod tests {
    use super::*;
    use prost_types::field_descriptor_proto::{Label, Type};
    use prost_types::{
        DescriptorProto, EnumDescriptorProto, EnumValueDescriptorProto, FieldDescriptorProto, MessageOptions,
        MethodDescriptorProto, MethodOptions, OneofDescriptorProto, ServiceDescriptorProto,
    };

    fn field(name: &str, number: i32, kind: Type) -> FieldDescriptorProto {
        FieldDescriptorProto {
            name: Some(name.into()),
            number: Some(number),
            label: Some(Label::Optional as i32),
            r#type: Some(kind as i32),
            ..Default::default()
        }
    }

    /// A field that holds a message or an enum, by its whole name.
    fn of(name: &str, number: i32, kind: Type, named: &str) -> FieldDescriptorProto {
        FieldDescriptorProto { type_name: Some(format!(".{named}")), ..field(name, number, kind) }
    }

    fn many(field: FieldDescriptorProto) -> FieldDescriptorProto {
        FieldDescriptorProto { label: Some(Label::Repeated as i32), ..field }
    }

    fn message(name: &str, fields: Vec<FieldDescriptorProto>) -> DescriptorProto {
        DescriptorProto { name: Some(name.into()), field: fields, ..Default::default() }
    }

    fn method(name: &str, takes: &str, gives: &str, stream_in: bool, stream_out: bool) -> MethodDescriptorProto {
        MethodDescriptorProto {
            name: Some(name.into()),
            input_type: Some(format!(".{takes}")),
            output_type: Some(format!(".{gives}")),
            client_streaming: Some(stream_in),
            server_streaming: Some(stream_out),
            ..Default::default()
        }
    }

    fn states(values: &[(&str, i32)]) -> EnumDescriptorProto {
        let value = |(name, number): &(&str, i32)| EnumValueDescriptorProto {
            name: Some(name.to_string()),
            number: Some(*number),
            ..Default::default()
        };
        EnumDescriptorProto {
            name: Some("State".into()),
            value: values.iter().map(value).collect(),
            ..Default::default()
        }
    }

    /// A shop, as `protoc` would describe it. The messages are, in order: `Address`, `Geo`,
    /// `Spot`, `NewOrder`, `Order`, `Tree`.
    fn shop() -> FileDescriptorProto {
        let oneof = |name: &str| OneofDescriptorProto { name: Some(name.into()), ..Default::default() };
        let placing = DescriptorProto {
            // What a map is on the wire: a list of entries, each a key and a value.
            nested_type: vec![DescriptorProto {
                options: Some(MessageOptions { map_entry: Some(true), ..Default::default() }),
                ..message("PricesEntry", vec![field("key", 1, Type::String), field("value", 2, Type::Int64)])
            }],
            oneof_decl: vec![oneof("gift"), oneof("_note")],
            ..message(
                "NewOrder",
                vec![
                    field("sku", 1, Type::String),
                    field("count", 2, Type::Int32),
                    of("to", 3, Type::Message, "shop.Address"),
                    FieldDescriptorProto {
                        oneof_index: Some(1),
                        proto3_optional: Some(true),
                        ..field("note", 4, Type::String)
                    },
                    many(field("tags", 5, Type::String)),
                    FieldDescriptorProto { oneof_index: Some(0), ..field("card", 6, Type::String) },
                    FieldDescriptorProto { oneof_index: Some(0), ..field("wrap", 7, Type::Bool) },
                    of("state", 8, Type::Enum, "shop.State"),
                    many(of("prices", 9, Type::Message, "shop.NewOrder.PricesEntry")),
                    field("seal", 10, Type::Bytes),
                    field("big_number", 11, Type::Uint64),
                    of("at", 12, Type::Message, "google.protobuf.Timestamp"),
                    of("wait", 13, Type::Message, "google.protobuf.Duration"),
                    of("nick", 14, Type::Message, "google.protobuf.StringValue"),
                    of("more", 15, Type::Message, "google.protobuf.Struct"),
                ],
            )
        };
        let talk = MethodDescriptorProto {
            options: Some(MethodOptions { deprecated: Some(true), ..Default::default() }),
            ..method("Talk", "shop.Order", "shop.Order", true, true)
        };
        FileDescriptorProto {
            name: Some("shop.proto".into()),
            package: Some("shop".into()),
            syntax: Some("proto3".into()),
            dependency: ["timestamp", "duration", "wrappers", "struct"]
                .iter()
                .map(|name| format!("google/protobuf/{name}.proto"))
                .collect(),
            message_type: vec![
                message("Address", vec![field("city", 1, Type::String), of("geo", 2, Type::Message, "shop.Geo")]),
                message("Geo", vec![field("lat", 1, Type::Double), of("spot", 2, Type::Message, "shop.Spot")]),
                message("Spot", vec![field("name", 1, Type::String)]),
                placing,
                message(
                    "Order",
                    vec![
                        field("id", 1, Type::String),
                        field("total_cents", 2, Type::Int64),
                        of("state", 3, Type::Enum, "shop.State"),
                        of("to", 4, Type::Message, "shop.Address"),
                        many(field("tags", 5, Type::String)),
                    ],
                ),
                message("Tree", vec![field("name", 1, Type::String), of("child", 2, Type::Message, "shop.Tree")]),
            ],
            enum_type: vec![states(&[("STATE_UNKNOWN", 0), ("OPEN", 1), ("PAID", 2)])],
            service: vec![ServiceDescriptorProto {
                name: Some("Orders".into()),
                method: vec![
                    method("Place", "shop.NewOrder", "shop.Order", false, false),
                    method("Watch", "shop.Order", "shop.Order", false, true),
                    method("Import", "shop.NewOrder", "shop.Order", true, false),
                    talk,
                    method("Grow", "shop.Tree", "shop.Tree", false, false),
                ],
                ..Default::default()
            }],
            ..Default::default()
        }
    }

    /// A file in the older syntax, where every field says whether it must be given, and a service
    /// a server has for its own upkeep.
    fn others() -> Vec<FileDescriptorProto> {
        let must = |field: FieldDescriptorProto| FieldDescriptorProto { label: Some(Label::Required as i32), ..field };
        let old = FileDescriptorProto {
            name: Some("old.proto".into()),
            package: Some("old".into()),
            message_type: vec![message(
                "Legacy",
                vec![
                    must(field("id", 1, Type::String)),
                    field("note", 2, Type::String),
                    many(field("numbers", 3, Type::Int32)),
                    must(of("at", 4, Type::Message, "old.Legacy")),
                ],
            )],
            service: vec![ServiceDescriptorProto {
                name: Some("Archive".into()),
                method: vec![method("Get", "old.Legacy", "old.Legacy", false, false)],
                ..Default::default()
            }],
            ..Default::default()
        };
        let health = FileDescriptorProto {
            name: Some("grpc/health/v1/health.proto".into()),
            package: Some("grpc.health.v1".into()),
            syntax: Some("proto3".into()),
            message_type: vec![message("HealthCheckRequest", vec![field("service", 1, Type::String)])],
            service: vec![ServiceDescriptorProto {
                name: Some("Health".into()),
                method: vec![method(
                    "Check",
                    "grpc.health.v1.HealthCheckRequest",
                    "grpc.health.v1.HealthCheckRequest",
                    false,
                    false,
                )],
                ..Default::default()
            }],
            ..Default::default()
        };
        vec![old, health]
    }

    fn pool(files: Vec<FileDescriptorProto>) -> DescriptorPool {
        let mut pool = DescriptorPool::global();
        pool.add_file_descriptor_protos(files).unwrap();
        pool
    }

    fn whole() -> DescriptorPool {
        pool([vec![shop()], others()].concat())
    }

    fn said(found: &Compared) -> Vec<(&str, &str, &str)> {
        found.changes.iter().map(|one| (one.operation.as_str(), one.level, one.text.as_str())).collect()
    }

    #[test]
    fn every_method_is_an_operation_told_by_the_name_grpc_calls_it_by() {
        let found = operations(&whole());
        let ids: Vec<&str> = found.iter().map(|one| one.id.as_str()).collect();
        assert_eq!(
            ids,
            [
                "shop.Orders/Place",
                "shop.Orders/Watch",
                "shop.Orders/Import",
                "shop.Orders/Talk",
                "shop.Orders/Grow",
                "old.Archive/Get"
            ],
            "the service a server has for its own upkeep, grpc.health.v1.Health, is not what the project offers"
        );
        let ways: Vec<&str> = found.iter().filter_map(|one| one.grpc).collect();
        assert_eq!(ways, ["unary", "server", "client", "both", "unary", "unary"]);
        let place = &found[0];
        assert_eq!((place.method.as_str(), place.path.as_str(), place.graphql), ("POST", "/shop.Orders/Place", None));
        assert_eq!(place.summary, "Takes shop.NewOrder and gives shop.Order.");
        assert_eq!(found[1].summary, "Takes shop.Order and gives a stream of shop.Order.");
        assert_eq!(found[2].summary, "Takes a stream of shop.NewOrder and gives shop.Order.");
        assert_eq!(found[3].summary, "Takes a stream of shop.Order and gives a stream of shop.Order.");
        assert_eq!((place.deprecated, found[3].deprecated), (false, true));
        assert!(place.parameters.is_empty());
        assert_eq!(place.body.as_ref().unwrap().kind, "application/json", "the body is written as JSON");
    }

    #[test]
    fn a_request_to_start_from_has_what_is_always_sent_and_goes_two_messages_down() {
        let pool = whole();
        let message = |name: &str| pool.get_message_by_name(name).unwrap();
        let started = |name: &str| serde_json::from_str::<Value>(&start(&message(name))).unwrap();
        assert_eq!(
            started("shop.NewOrder"),
            json!({
                "sku": "", "count": 0, "tags": [], "state": "STATE_UNKNOWN", "prices": {}, "seal": "", "bigNumber": 0,
                // Two messages down, and no further: the `spot` of the `geo` is left for the user.
                "to": { "city": "", "geo": { "lat": 0 } },
                // The types of protobuf itself, each the way it is written in JSON.
                "at": "1970-01-01T00:00:00Z", "wait": "0s", "more": {}
            }),
            "`note` may be left out, `card` and `wrap` are one of two, and `nick` is nothing until it is given"
        );
        // A message that holds itself ends.
        assert_eq!(started("shop.Tree"), json!({ "name": "", "child": { "name": "", "child": { "name": "" } } }));
        // It is laid out, with the fields in the order the message has them and not by the alphabet.
        assert_eq!(
            start(&message("shop.Tree")),
            "{\n  \"name\": \"\",\n  \"child\": {\n    \"name\": \"\",\n    \"child\": {\n      \"name\": \"\"\n    }\n  }\n}"
        );
        assert_eq!(start(&pool.get_message_by_name("google.protobuf.Empty").unwrap()), "{}");
        // The older syntax says which fields must be given: those, and lists, are there.
        assert_eq!(
            started("old.Legacy"),
            json!({ "id": "", "numbers": [], "at": { "id": "", "numbers": [], "at": { "id": "", "numbers": [] } } })
        );
        // What a request starts from is a request that can be sent.
        for name in ["shop.NewOrder", "shop.Order", "shop.Tree", "shop.Address"] {
            let made = message_of(&message(name), &start(&message(name)));
            assert!(made.is_ok(), "{name}: {:?}", made.err());
        }
        let operations = operations(&pool);
        assert_eq!(operations[4].body.as_ref().unwrap().example, start(&message("shop.Tree")));
    }

    #[test]
    fn a_body_of_json_becomes_a_message_and_a_message_comes_back_as_json() {
        let pool = whole();
        let order = pool.get_message_by_name("shop.Order").unwrap();
        // Written with the names of JSON or with the names of the `.proto`: both are read.
        let made =
            message_of(&order, r#"{ "id": "7", "total_cents": 1250, "state": "PAID", "to": { "city": "Riga" } }"#)
                .unwrap();
        let bytes = made.encode_to_vec();
        // On the wire it is protobuf: the field 1 as a text of one sign, and so on.
        assert_eq!(&bytes[..3], [0x0a, 0x01, b'7']);
        let back = DynamicMessage::decode(order.clone(), bytes.as_slice()).unwrap();
        let read = |message: &DynamicMessage| serde_json::from_str::<Value>(&json_of(message).unwrap()).unwrap();
        assert_eq!(
            json_of(&back).unwrap(),
            r#"{"id":"7","totalCents":"1250","state":"PAID","to":{"city":"Riga"},"tags":[]}"#,
            "the fields stand in the order the message has them"
        );
        assert_eq!(
            read(&back),
            json!({ "id": "7", "totalCents": "1250", "state": "PAID", "to": { "city": "Riga" }, "tags": [] }),
            "a whole number of 64 bits is a text, a list with nothing in it is written, a message that was not given is not"
        );
        assert_eq!(
            read(&message_of(&order, "  ").unwrap()),
            json!({ "id": "", "totalCents": "0", "state": "STATE_UNKNOWN", "tags": [] }),
            "no body is a message with nothing set"
        );

        let placing = pool.get_message_by_name("shop.NewOrder").unwrap();
        let filled = message_of(
            &placing,
            r#"{ "sku": "tea", "wrap": true, "note": "", "prices": { "tea": 5 }, "at": "2026-12-12T10:00:00Z", "nick": "V" }"#,
        )
        .unwrap();
        let read = read(&DynamicMessage::decode(placing.clone(), filled.encode_to_vec().as_slice()).unwrap());
        assert_eq!(
            (&read["wrap"], &read["note"], &read["prices"], &read["at"], &read["nick"]),
            (&json!(true), &json!(""), &json!({ "tea": "5" }), &json!("2026-12-12T10:00:00Z"), &json!("V"))
        );
        assert_eq!(read.get("card"), None, "the other of the two was not given");

        for (body, why) in [
            (r#"{ "skuu": "tea" }"#, "skuu"),
            (r#"{ "count": "many" }"#, "invalid digit"),
            (r#"{ "card": "hi", "wrap": true }"#, "gift"),
            (r#"{ "state": "LOST" }"#, "LOST"),
            ("{ sku: tea }", "key must be a string"),
            (r#"{ "sku": "tea" } and more"#, "trailing characters"),
            ("[]", "invalid type"),
        ] {
            let error = message_of(&placing, body).unwrap_err().to_string();
            assert!(error.starts_with("The body is not a shop.NewOrder written as JSON: "), "{error}");
            assert!(error.contains(why), "{body}: {error}");
        }
    }

    #[test]
    fn the_headers_of_a_request_go_as_metadata_without_the_ones_grpc_writes_itself() {
        let pair = |name: &str, value: &str| (name.to_string(), value.to_string());
        let made = metadata_of(&[
            pair("Authorization", "Bearer shop-key"),
            pair("Content-Type", "application/json"),
            pair("X-Trace", "t-1"),
            pair("grpc-timeout", "1S"),
            pair("TE", "trailers"),
        ])
        .unwrap();
        let shown: Vec<(&str, &str)> =
            made.iter().map(|(name, value)| (name.as_str(), value.to_str().unwrap())).collect();
        assert_eq!(shown, [("authorization", "Bearer shop-key"), ("x-trace", "t-1")]);
        assert!(metadata_of(&[pair("x-seal-bin", "AAEC")]).unwrap_err().to_string().contains("metadata in bytes"));
        assert!(metadata_of(&[pair("x-name", "two\nlines")]).unwrap_err().to_string().contains("cannot carry"));
        assert!(metadata_of(&[pair("x name", "1")]).unwrap_err().to_string().contains("not a name metadata"));
    }

    #[test]
    fn an_answer_of_grpc_is_told_by_what_it_says_it_is_and_a_status_by_its_name() {
        let mut headers = HeaderMap::new();
        assert!(!is_grpc(&headers), "a server of plain HTTP/2 says nothing of gRPC");
        headers.insert("content-type", "text/plain".parse().unwrap());
        assert!(!is_grpc(&headers));
        headers.insert("content-type", "application/grpc+proto".parse().unwrap());
        assert!(is_grpc(&headers));
        assert_eq!((code_name(Code::Ok), code_name(Code::NotFound)), ("OK", "NOT_FOUND"));
        assert_eq!(code_name(Code::from_i32(4)), "DEADLINE_EXCEEDED");
        assert!(own_service("grpc.reflection.v1alpha.ServerReflection") && !own_service("shop.Orders"));
    }

    #[test]
    fn what_two_services_offer_is_compared_by_what_a_client_of_the_base_would_meet() {
        let base = whole();
        let mut branch = shop();
        // The methods: one is gone, one takes another message, one no longer gives a stream, one is new.
        let methods = &mut branch.service[0].method;
        methods.remove(2);
        methods[0].input_type = Some(".shop.Order".into());
        methods[1].server_streaming = Some(false);
        methods.push(method("Cancel", "shop.Order", "shop.Order", false, false));
        // An order no longer says its total, its tags are one text, its state moved, and it says a new thing.
        let order = &mut branch.message_type[4].field;
        order.remove(1);
        order[1].number = Some(9);
        order[3] = field("tags", 5, Type::String);
        order.push(field("gift", 6, Type::String));
        // A state is gone, one has another number, one is new.
        branch.enum_type = vec![states(&[("STATE_UNKNOWN", 0), ("OPEN", 4), ("SENT", 3)])];
        // Two messages down from what a method takes.
        branch.message_type[1].field[0] = field("lat", 1, Type::Float);
        let found = compare(&base, &pool([vec![branch], others()].concat()));

        assert_eq!(
            said(&found),
            [
                ("shop.Orders/Import", "breaking", "It is gone"),
                ("shop.Orders/Place", "breaking", "It now takes `shop.Order` (it was `shop.NewOrder`)"),
                ("shop.Orders/Watch", "breaking", "It no longer gives a stream"),
                ("message shop.Geo", "breaking", "`lat` is now `float` (it was `double`)"),
                ("message shop.Order", "breaking", "`total_cents` is gone"),
                ("message shop.Order", "breaking", "`state` is now the field 9 (it was 3)"),
                ("message shop.Order", "breaking", "`tags` is now `string` (it was `repeated string`)"),
                ("enum shop.State", "breaking", "`OPEN` is now the number 4 (it was 1)"),
                ("enum shop.State", "breaking", "It no longer has the value `PAID`"),
                ("enum shop.State", "careful", "It can now be `SENT`"),
                ("shop.Orders/Cancel", "safe", "It is new"),
                ("message shop.Order", "safe", "`gift` is new")
            ]
        );
        // A change of a message is said once, and every method that takes or gives the message is told of it.
        assert_eq!(found.touches["shop.Orders/Watch"], ["message shop.Geo", "message shop.Order", "enum shop.State"]);
        assert_eq!(found.touches["shop.Orders/Cancel"], found.touches["shop.Orders/Watch"]);
        // What a method took in the base counts too: the message it no longer takes may be what a client still sends.
        assert_eq!(found.touches["shop.Orders/Place"], found.touches["shop.Orders/Watch"]);
        assert!(!found.touches.contains_key("shop.Orders/Grow") && !found.touches.contains_key("old.Archive/Get"));
        assert!(compare(&base, &base).changes.is_empty());

        // A method that is marked as deprecated, and a map whose values are of another kind.
        let mut branch = shop();
        branch.service[0].method[0].options = Some(MethodOptions { deprecated: Some(true), ..Default::default() });
        branch.message_type[3].nested_type[0].field[1] = field("value", 2, Type::String);
        let found = compare(&base, &pool([vec![branch], others()].concat()));
        assert_eq!(
            said(&found),
            [
                (
                    "message shop.NewOrder",
                    "breaking",
                    "`prices` is now `map<string, string>` (it was `map<string, int64>`)"
                ),
                ("shop.Orders/Place", "careful", "It is marked as deprecated")
            ]
        );
    }
}
