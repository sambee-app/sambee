//! Streams NDJSON records from a worker to an HTTP response.

use std::io;
use std::pin::Pin;
use std::task::{Context, Poll};

use axum::body::Body;
use axum::http::header;
use axum::response::Response;
use tokio::io::{AsyncRead, ReadBuf};
use tokio::sync::mpsc;
use tokio_util::io::ReaderStream;

use super::errors::ApiError;

/// Reads records from a channel. The guard lives as long as the response, so it can stop the worker when the client leaves.
pub(super) struct RecordReader<Guard> {
    receiver: mpsc::Receiver<Vec<u8>>,
    current: Vec<u8>,
    position: usize,
    _guard: Guard,
}

impl<Guard: Send + Unpin + 'static> RecordReader<Guard> {
    pub(super) fn new(receiver: mpsc::Receiver<Vec<u8>>, guard: Guard) -> Self {
        Self {
            receiver,
            current: Vec::new(),
            position: 0,
            _guard: guard,
        }
    }

    pub(super) fn response(self) -> Result<Response, ApiError> {
        Response::builder()
            .header(header::CONTENT_TYPE, "application/x-ndjson")
            .header(header::CACHE_CONTROL, "no-store")
            .body(Body::from_stream(ReaderStream::new(self)))
            .map_err(|_| ApiError::Internal("The response stream could not be created. Try again.".into()))
    }
}

impl<Guard: Unpin> AsyncRead for RecordReader<Guard> {
    fn poll_read(mut self: Pin<&mut Self>, cx: &mut Context<'_>, buf: &mut ReadBuf<'_>) -> Poll<io::Result<()>> {
        if self.position == self.current.len() {
            match self.receiver.poll_recv(cx) {
                Poll::Ready(Some(bytes)) => {
                    self.current = bytes;
                    self.position = 0;
                }
                Poll::Ready(None) => return Poll::Ready(Ok(())),
                Poll::Pending => return Poll::Pending,
            }
        }
        let length = buf.remaining().min(self.current.len() - self.position);
        buf.put_slice(&self.current[self.position..self.position + length]);
        self.position += length;
        Poll::Ready(Ok(()))
    }
}
