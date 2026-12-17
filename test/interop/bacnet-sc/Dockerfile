# The BACnet Stack's BACnet/SC hub (bacschub) and demo server (bacserv on the
# BACnet/SC data link), built from a pinned release: a hub and a device that are
# not ours, for scripts/interop.sh. The test certificates are mounted at /sc/certs
# (packages/bacnet/test/certs); the stack takes relative paths only.
#
# libwebsockets is built from a pinned release with LWS_MAX_SMP=32, as the
# stack's own CI does: Debian's package has LWS_MAX_SMP=1, with which the stack
# runs a service thread per connection on a library built for one, and its
# README warns of rare crashes (src/bacnet/datalink/bsc/README.md).
FROM debian:bookworm-slim AS build
RUN apt-get update && apt-get install -y --no-install-recommends build-essential cmake git ca-certificates \
    libssl-dev libcap-dev \
  && rm -rf /var/lib/apt/lists/*
RUN git clone --depth 1 --branch v4.3.3 https://github.com/warmcat/libwebsockets.git /lws \
  && cmake -S /lws -B /lws/build -DCMAKE_BUILD_TYPE=Release -DLWS_MAX_SMP=32 \
    -DLWS_WITH_MINIMAL_EXAMPLES=OFF -DLWS_WITHOUT_TESTAPPS=ON \
  && cmake --build /lws/build -j"$(nproc)" \
  && cmake --install /lws/build \
  && ldconfig
RUN git clone --depth 1 --branch bacnet-stack-1.6.1 https://github.com/bacnet-stack/bacnet-stack.git /src
WORKDIR /src
RUN make bsc sc-hub

FROM debian:bookworm-slim
RUN apt-get update && apt-get install -y --no-install-recommends libssl3 libcap2 \
  && rm -rf /var/lib/apt/lists/*
COPY --from=build /usr/local/lib/libwebsockets.so.19 /usr/local/lib/
RUN ldconfig
COPY --from=build /src/bin/bacschub /src/bin/bacserv /usr/local/bin/
COPY run.sh /usr/local/bin/run.sh
WORKDIR /sc
EXPOSE 50050
ENTRYPOINT ["/usr/local/bin/run.sh"]
