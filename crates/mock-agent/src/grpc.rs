//! A practice service that speaks gRPC, for the tests of the API view.
//!
//! `ae-mock-agent grpc` is a real server of gRPC over HTTP/2: a small shop
//! that answers a few methods and says what it offers by the reflection
//! protocol, the way a server of a project does when reflection is turned on.
//!
//! Nothing here is generated from a `.proto`: the messages are written by
//! hand, and so is the description the reflection gives, so a build needs no
//! `protoc`. As a `.proto` the shop would read:
//!
//! ```proto
//! // shop/places.proto
//! message Address { string city = 1; string street = 2; }
//!
//! // shop.proto, which imports the one above and google/protobuf/timestamp.proto
//! enum State { STATE_UNKNOWN = 0; OPEN = 1; PAID = 2; SENT = 3; }
//! message GetOrderRequest { string id = 1; }
//! message NewOrder {
//!   string sku = 1; int32 count = 2; Address to = 3; optional string note = 4;
//!   repeated string tags = 5; oneof gift { string card = 6; bool wrap = 7; }
//! }
//! message Order {
//!   string id = 1; string sku = 2; int32 count = 3; State state = 4;
//!   int64 total_cents = 5; google.protobuf.Timestamp placed = 6; Address to = 7;
//! }
//! message ListOrdersRequest { State state = 1; int32 first = 2; }
//! message Summary { int32 orders = 1; }
//! message Note { string text = 1; }
//! service Orders {
//!   rpc GetOrder(GetOrderRequest) returns (Order);
//!   rpc PlaceOrder(NewOrder) returns (Order);
//!   rpc ListOrders(ListOrdersRequest) returns (stream Order);
//!   rpc ImportOrders(stream NewOrder) returns (Summary);
//!   rpc Talk(stream Note) returns (stream Note);
//!   rpc CancelOrder(GetOrderRequest) returns (Order);
//! }
//! ```
//!
//! - `--port N` is where it listens on this computer; without it, a free port.
//!   The first line it prints is `listening on 127.0.0.1:N`.
//! - `--reflection v1|v1alpha|both|none` is which names of the reflection
//!   protocol it answers to. Many servers have only the older one, and some none.
//! - `--base` is the shop as it was before the task: an order still says its
//!   `total`, a new order has no `count`, nothing is ever `SENT`, and there is
//!   no `CancelOrder`.
//!
//! What it answers:
//!
//! - `GetOrder` knows one order, the one with the id `7`, and says `NOT_FOUND`
//!   of any other. It says who served the answer in a header, and where it
//!   looked after a failed one.
//! - `PlaceOrder` gives the order back as it was placed, and says
//!   `INVALID_ARGUMENT` when no `sku` is given.
//! - `ListOrders` gives a stream of `first` orders, three when none is asked for.
//! - `CancelOrder` gives the order back. The base has no such method.
//!
//! The two methods that take a stream are described and not answered: the
//! editor lists them and does not send them yet.

use prost_types::field_descriptor_proto::{Label, Type};
use prost_types::{
    DescriptorProto, EnumDescriptorProto, EnumValueDescriptorProto, FieldDescriptorProto, FileDescriptorProto,
    FileDescriptorSet, MethodDescriptorProto, OneofDescriptorProto, ServiceDescriptorProto, Timestamp,
};
use std::io::Write;
use std::net::SocketAddr;
use tonic::codegen::{Body, BoxFuture, Context, Poll, Service, StdError, http, tokio_stream};
use tonic::metadata::MetadataMap;
use tonic::server::{NamedService, ServerStreamingService, UnaryService};
use tonic::service::Routes;
use tonic::transport::Server;
use tonic::transport::server::TcpIncoming;
use tonic::{Code, Request, Response, Status};
use tonic_prost::ProstCodec;

// ----- the messages -----

#[derive(Clone, PartialEq, prost::Message)]
struct Address {
    #[prost(string, tag = "1")]
    city: String,
    #[prost(string, tag = "2")]
    street: String,
}

#[derive(Clone, PartialEq, prost::Message)]
struct GetOrderRequest {
    #[prost(string, tag = "1")]
    id: String,
}

#[derive(Clone, PartialEq, prost::Message)]
struct NewOrder {
    #[prost(string, tag = "1")]
    sku: String,
    #[prost(int32, tag = "2")]
    count: i32,
    #[prost(message, optional, tag = "3")]
    to: Option<Address>,
}

#[derive(Clone, PartialEq, prost::Message)]
struct Order {
    #[prost(string, tag = "1")]
    id: String,
    #[prost(string, tag = "2")]
    sku: String,
    #[prost(int32, tag = "3")]
    count: i32,
    #[prost(int32, tag = "4")]
    state: i32,
    #[prost(int64, tag = "5")]
    total_cents: i64,
    #[prost(message, optional, tag = "6")]
    placed: Option<Timestamp>,
    #[prost(message, optional, tag = "7")]
    to: Option<Address>,
}

#[derive(Clone, PartialEq, prost::Message)]
struct ListOrdersRequest {
    #[prost(int32, tag = "1")]
    state: i32,
    #[prost(int32, tag = "2")]
    first: i32,
}

const OPEN: i32 = 1;
const PAID: i32 = 2;

// ----- the description the reflection gives -----

/// `total_cents` as JSON names it: `totalCents`. `protoc` writes this name into every description.
fn json_name(name: &str) -> String {
    let mut out = String::new();
    let mut upper = false;
    for sign in name.chars() {
        match sign {
            '_' => upper = true,
            _ if upper => {
                out.extend(sign.to_uppercase());
                upper = false;
            }
            _ => out.push(sign),
        }
    }
    out
}

fn field(name: &str, number: i32, kind: Type) -> FieldDescriptorProto {
    FieldDescriptorProto {
        name: Some(name.into()),
        number: Some(number),
        label: Some(Label::Optional as i32),
        r#type: Some(kind as i32),
        json_name: Some(json_name(name)),
        ..Default::default()
    }
}

/// A field that holds a message or an enum of the shop.
fn of(name: &str, number: i32, kind: Type, named: &str) -> FieldDescriptorProto {
    FieldDescriptorProto { type_name: Some(named.into()), ..field(name, number, kind) }
}

fn message(name: &str, fields: Vec<FieldDescriptorProto>) -> DescriptorProto {
    DescriptorProto { name: Some(name.into()), field: fields, ..Default::default() }
}

fn method(name: &str, takes: &str, gives: &str, stream_in: bool, stream_out: bool) -> MethodDescriptorProto {
    MethodDescriptorProto {
        name: Some(name.into()),
        input_type: Some(format!(".shop.{takes}")),
        output_type: Some(format!(".shop.{gives}")),
        client_streaming: stream_in.then_some(true),
        server_streaming: stream_out.then_some(true),
        ..Default::default()
    }
}

/// The files that describe the shop: as the task has it, or as the base had it.
fn described(base: bool) -> FileDescriptorSet {
    let places = FileDescriptorProto {
        name: Some("shop/places.proto".into()),
        package: Some("shop".into()),
        syntax: Some("proto3".into()),
        message_type: vec![message("Address", vec![field("city", 1, Type::String), field("street", 2, Type::String)])],
        ..Default::default()
    };

    let mut states = vec![("STATE_UNKNOWN", 0), ("OPEN", 1), ("PAID", 2)];
    let mut placing = vec![field("sku", 1, Type::String)];
    let mut order = vec![
        field("id", 1, Type::String),
        field("sku", 2, Type::String),
        field("count", 3, Type::Int32),
        of("state", 4, Type::Enum, ".shop.State"),
        field("total_cents", 5, Type::Int64),
        of("placed", 6, Type::Message, ".google.protobuf.Timestamp"),
        of("to", 7, Type::Message, ".shop.Address"),
    ];
    let mut methods = vec![
        method("GetOrder", "GetOrderRequest", "Order", false, false),
        method("PlaceOrder", "NewOrder", "Order", false, false),
        method("ListOrders", "ListOrdersRequest", "Order", false, true),
        method("ImportOrders", "NewOrder", "Summary", true, false),
        method("Talk", "Note", "Note", true, true),
    ];
    match base {
        true => order.push(field("total", 8, Type::Double)),
        false => {
            states.push(("SENT", 3));
            placing.push(field("count", 2, Type::Int32));
            methods.push(method("CancelOrder", "GetOrderRequest", "Order", false, false));
        }
    }
    placing.extend([
        of("to", 3, Type::Message, ".shop.Address"),
        // One that may be left out: `protoc` writes it as the only member of a oneof of its own.
        FieldDescriptorProto { oneof_index: Some(1), proto3_optional: Some(true), ..field("note", 4, Type::String) },
        FieldDescriptorProto { label: Some(Label::Repeated as i32), ..field("tags", 5, Type::String) },
        FieldDescriptorProto { oneof_index: Some(0), ..field("card", 6, Type::String) },
        FieldDescriptorProto { oneof_index: Some(0), ..field("wrap", 7, Type::Bool) },
    ]);
    let oneof = |name: &str| OneofDescriptorProto { name: Some(name.into()), ..Default::default() };

    let shop = FileDescriptorProto {
        name: Some("shop.proto".into()),
        package: Some("shop".into()),
        syntax: Some("proto3".into()),
        dependency: vec!["shop/places.proto".into(), "google/protobuf/timestamp.proto".into()],
        message_type: vec![
            message("GetOrderRequest", vec![field("id", 1, Type::String)]),
            DescriptorProto { oneof_decl: vec![oneof("gift"), oneof("_note")], ..message("NewOrder", placing) },
            message("Order", order),
            message(
                "ListOrdersRequest",
                vec![of("state", 1, Type::Enum, ".shop.State"), field("first", 2, Type::Int32)],
            ),
            message("Summary", vec![field("orders", 1, Type::Int32)]),
            message("Note", vec![field("text", 1, Type::String)]),
        ],
        enum_type: vec![EnumDescriptorProto {
            name: Some("State".into()),
            value: states
                .into_iter()
                .map(|(name, number)| EnumValueDescriptorProto {
                    name: Some(name.into()),
                    number: Some(number),
                    ..Default::default()
                })
                .collect(),
            ..Default::default()
        }],
        service: vec![ServiceDescriptorProto { name: Some("Orders".into()), method: methods, ..Default::default() }],
        ..Default::default()
    };
    FileDescriptorSet { file: vec![places, shop] }
}

// ----- the service -----

/// A method that takes one message and gives one, as a function.
struct One<F>(F);

impl<F, Asked, Given> UnaryService<Asked> for One<F>
where
    F: FnMut(Request<Asked>) -> Result<Response<Given>, Status>,
    Given: Send + 'static,
{
    type Response = Given;
    type Future = std::future::Ready<Result<Response<Given>, Status>>;

    fn call(&mut self, request: Request<Asked>) -> Self::Future {
        std::future::ready((self.0)(request))
    }
}

/// A method that takes one message and gives a stream of them, as a function that gives them all.
struct Many<F>(F);

impl<F, Asked, Given> ServerStreamingService<Asked> for Many<F>
where
    F: FnMut(Request<Asked>) -> Result<Vec<Given>, Status>,
    Given: Send + 'static,
{
    type Response = Given;
    type ResponseStream = tokio_stream::Iter<std::vec::IntoIter<Result<Given, Status>>>;
    type Future = std::future::Ready<Result<Response<Self::ResponseStream>, Status>>;

    fn call(&mut self, request: Request<Asked>) -> Self::Future {
        let given = (self.0)(request).map(|all| {
            let each: Vec<Result<Given, Status>> = all.into_iter().map(Ok).collect();
            Response::new(tokio_stream::iter(each))
        });
        std::future::ready(given)
    }
}

fn order(id: &str, state: i32) -> Order {
    Order {
        id: id.into(),
        sku: "tea-1".into(),
        count: 2,
        state,
        total_cents: 1250,
        placed: Some(Timestamp { seconds: 1_700_000_000, nanos: 0 }),
        to: Some(Address { city: "Riga".into(), street: String::new() }),
    }
}

fn get_order(request: Request<GetOrderRequest>) -> Result<Response<Order>, Status> {
    let asked_as = request.metadata().get("authorization").cloned();
    let id = request.into_inner().id;
    if id != "7" {
        // What follows a failed answer is read too: it says where the shop looked.
        let mut after = MetadataMap::new();
        after.insert("x-looked-in", "orders".parse().expect("a plain word"));
        return Err(Status::with_metadata(Code::NotFound, format!("No order has the id \"{id}\""), after));
    }
    let mut answer = Response::new(order(&id, PAID));
    answer.metadata_mut().insert("x-served-by", "practice".parse().expect("a plain word"));
    // Who asked, as the request said it: a header kept for the project goes with every request.
    if let Some(asked_as) = asked_as {
        answer.metadata_mut().insert("x-asked-as", asked_as);
    }
    Ok(answer)
}

fn place_order(request: Request<NewOrder>) -> Result<Response<Order>, Status> {
    let asked = request.into_inner();
    if asked.sku.is_empty() {
        return Err(Status::invalid_argument("A sku is needed"));
    }
    Ok(Response::new(Order { sku: asked.sku, count: asked.count, to: asked.to, ..order("8", OPEN) }))
}

fn list_orders(request: Request<ListOrdersRequest>) -> Result<Vec<Order>, Status> {
    let asked = request.into_inner();
    let (count, state) =
        (if asked.first > 0 { asked.first } else { 3 }, if asked.state > 0 { asked.state } else { OPEN });
    Ok((1..=count).map(|number| order(&number.to_string(), state)).collect())
}

fn cancel_order(request: Request<GetOrderRequest>) -> Result<Response<Order>, Status> {
    Ok(Response::new(order(&request.into_inner().id, 0)))
}

/// The service `shop.Orders`. `base` is the shop as it was before the task.
#[derive(Clone)]
struct Orders {
    base: bool,
}

impl NamedService for Orders {
    const NAME: &'static str = "shop.Orders";
}

impl<B> Service<http::Request<B>> for Orders
where
    B: Body + Send + 'static,
    B::Error: Into<StdError> + Send + 'static,
{
    type Response = http::Response<tonic::body::Body>;
    type Error = std::convert::Infallible;
    type Future = BoxFuture<Self::Response, Self::Error>;

    fn poll_ready(&mut self, _: &mut Context<'_>) -> Poll<Result<(), Self::Error>> {
        Poll::Ready(Ok(()))
    }

    fn call(&mut self, request: http::Request<B>) -> Self::Future {
        let base = self.base;
        Box::pin(async move {
            let path = request.uri().path().to_string();
            Ok(match path.as_str() {
                "/shop.Orders/GetOrder" => {
                    tonic::server::Grpc::new(ProstCodec::default()).unary(One(get_order), request).await
                }
                "/shop.Orders/PlaceOrder" => {
                    tonic::server::Grpc::new(ProstCodec::default()).unary(One(place_order), request).await
                }
                "/shop.Orders/ListOrders" => {
                    tonic::server::Grpc::new(ProstCodec::default()).server_streaming(Many(list_orders), request).await
                }
                "/shop.Orders/CancelOrder" if !base => {
                    tonic::server::Grpc::new(ProstCodec::default()).unary(One(cancel_order), request).await
                }
                // A method the shop does not answer: said the way a server of gRPC says it.
                _ => {
                    let mut answer = http::Response::new(tonic::body::Body::default());
                    answer.headers_mut().insert(Status::GRPC_STATUS, (Code::Unimplemented as i32).into());
                    answer.headers_mut().insert(http::header::CONTENT_TYPE, tonic::metadata::GRPC_CONTENT_TYPE);
                    answer
                }
            })
        })
    }
}

/// The value that follows a flag among the arguments.
fn value_of(flag: &str) -> Option<String> {
    let arguments: Vec<String> = std::env::args().collect();
    arguments.iter().position(|one| one == flag).and_then(|at| arguments.get(at + 1)).cloned()
}

async fn serve(port: u16, reflection: &str, base: bool) -> Result<(), StdError> {
    let incoming = TcpIncoming::bind(SocketAddr::from(([127, 0, 0, 1], port)))?;
    // Said at once and in one line: a test reads the port from it.
    println!("listening on {}", incoming.local_addr()?);
    std::io::stdout().flush()?;

    let mut routes = Routes::builder();
    routes.add_service(Orders { base });
    let reflected = || tonic_reflection::server::Builder::configure().register_file_descriptor_set(described(base));
    if matches!(reflection, "v1" | "both") {
        routes.add_service(reflected().build_v1()?);
    }
    if matches!(reflection, "v1alpha" | "both") {
        routes.add_service(reflected().build_v1alpha()?);
    }
    Server::builder().add_routes(routes.routes()).serve_with_incoming(incoming).await?;
    Ok(())
}

pub fn run() {
    let port = value_of("--port").and_then(|port| port.parse().ok()).unwrap_or(0);
    let reflection = value_of("--reflection").unwrap_or_else(|| "both".into());
    let base = std::env::args().any(|one| one == "--base");
    let runtime = match tokio::runtime::Builder::new_current_thread().enable_all().build() {
        Ok(runtime) => runtime,
        Err(why) => {
            eprintln!("mock-agent: the practice service of gRPC could not start: {why}");
            std::process::exit(1);
        }
    };
    if let Err(why) = runtime.block_on(serve(port, &reflection, base)) {
        eprintln!("mock-agent: the practice service of gRPC stopped: {why}");
        std::process::exit(1);
    }
}
