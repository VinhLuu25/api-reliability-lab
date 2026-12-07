# syntax=docker/dockerfile:1

FROM golang:1.27-alpine AS build
WORKDIR /src
COPY . .
# A static binary needs no libc, so it runs on a distroless base.
RUN CGO_ENABLED=0 go build -trimpath -ldflags="-s -w" -o /out/faultproxy .

FROM gcr.io/distroless/static-debian13:nonroot
COPY --from=build /out/faultproxy /faultproxy
ENV LISTEN_ADDR=0.0.0.0:8080 \
    UPSTREAM_URL=http://api:3001
EXPOSE 8080
USER nonroot:nonroot
ENTRYPOINT ["/faultproxy"]
