# Build: docker build --platform linux/amd64 -t zele-mail-gateway gateway/
FROM rust:1.100-bookworm AS build
WORKDIR /build
COPY Cargo.toml Cargo.lock ./
# Dependencies first, so source changes reuse this layer.
RUN mkdir src && echo 'fn main() {}' > src/main.rs && cargo build --release --locked && rm -rf src
COPY src ./src
RUN touch src/main.rs && cargo build --release --locked

FROM gcr.io/distroless/cc-debian12:nonroot
COPY --from=build /build/target/release/zele-gateway /zele-gateway
USER nonroot
EXPOSE 1993 1465 8080
ENTRYPOINT ["/zele-gateway"]
