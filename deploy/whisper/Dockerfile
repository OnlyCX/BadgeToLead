# whisper.cpp, built from source: the official image exists only for Intel/AMD, Hetzner also rents Arm servers.
FROM debian:13-slim AS build
RUN apt-get update && apt-get install -y --no-install-recommends build-essential cmake ca-certificates
ADD --checksum=sha256:7ab15dc88022d2425ad94dcffd8abbf1b6d7018089b4e48d6b40780738e0b445 https://github.com/ggml-org/whisper.cpp/archive/refs/tags/v1.9.6.tar.gz /src.tgz
RUN mkdir /src && tar xzf /src.tgz -C /src --strip-components=1
# No tuning for this exact processor, so the image still runs after a server upgrade.
RUN arm=""; [ "$(uname -m)" != aarch64 ] || arm="-DGGML_CPU_ARM_ARCH=armv8.2-a+dotprod+fp16"; \
  cmake -S /src -B /build -DCMAKE_BUILD_TYPE=Release -DBUILD_SHARED_LIBS=OFF -DGGML_NATIVE=OFF -DWHISPER_BUILD_TESTS=OFF $arm \
  && cmake --build /build --target whisper-server -j "$(n=$(nproc); [ "$n" -gt 4 ] && echo 4 || echo "$n")"

FROM debian:13-slim
RUN apt-get update && apt-get install -y --no-install-recommends ffmpeg curl libgomp1 && rm -rf /var/lib/apt/lists/*
COPY --from=build /build/bin/whisper-server /usr/local/bin/
COPY --from=build /src/LICENSE /usr/share/doc/whisper.cpp/LICENSE
ADD --chmod=644 --checksum=sha256:ae85e4a935d7a567bd102fe55afc16bb595bdb618e11b2fc7591bc08120411bb https://huggingface.co/ggerganov/whisper.cpp/resolve/5359861c739e955e79d9a303bcbc70fb988958b1/ggml-small-q5_1.bin /model.bin
WORKDIR /tmp
USER 10001:10001
HEALTHCHECK --interval=30s --timeout=5s --start-period=60s --start-interval=2s CMD ["curl", "-fsS", "http://127.0.0.1:8000/health"]
CMD ["sh", "-c", "exec whisper-server --host 0.0.0.0 --port 8000 --model /model.bin --threads $(nproc) --language auto --convert --tmp-dir /tmp --inference-path /v1/audio/transcriptions"]
