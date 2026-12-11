import { Component, Suspense } from "react";
import { Link, useLocation } from "react-router-dom";

function isChunkLoadError(error) {
  return error?.name === "ChunkLoadError" || error?.code === "CSS_CHUNK_LOAD_FAILED";
}

export class RootErrorBoundary extends Component {
  state = { failed: false };

  static getDerivedStateFromError() {
    return { failed: true };
  }

  componentDidCatch(error, info) {
    console.error("Unhandled MusicDeck application error:", error, info);
  }

  render() {
    if (!this.state.failed) return this.props.children;
    return (
      <main className="root-error-fallback" role="alert" data-musicdeck-root-failed>
        <div className="route-error-card">
          <h1>Something went wrong</h1>
          <p>MusicDeck hit an unexpected error. Reload to restore your session.</p>
          <div className="route-error-actions">
            <button type="button" className="route-error-primary" onClick={() => window.location.reload()}>
              Reload MusicDeck
            </button>
          </div>
        </div>
      </main>
    );
  }
}

class RouteErrorBoundary extends Component {
  state = { failed: false, kind: null };

  static getDerivedStateFromError(error) {
    return {
      failed: true,
      kind: isChunkLoadError(error) ? "chunk" : "runtime",
    };
  }

  componentDidCatch(error, info) {
    console.error("Could not load a MusicDeck page:", error, info);
  }

  componentDidUpdate(previous) {
    if (this.state.failed && previous.path !== this.props.path) {
      this.setState({ failed: false, kind: null });
    }
  }

  render() {
    if (!this.state.failed) return this.props.children;
    if (this.state.kind === "chunk") {
      return (
        <div className="loading route-error-shell" role="alert" data-musicdeck-route-failed>
          <div className="route-error-card">
            <p>This page could not load. Reconnect if you are offline, then reload.</p>
            <div className="route-error-actions">
              <button type="button" className="route-error-primary" onClick={() => window.location.reload()}>
                Reload MusicDeck
              </button>
            </div>
          </div>
        </div>
      );
    }
    return (
      <div className="loading route-error-shell" role="alert" data-musicdeck-route-failed>
        <div className="route-error-card">
          <h2>Something went wrong</h2>
          <p>This page ran into an unexpected error. Your playback is still intact.</p>
          <div className="route-error-actions">
            <button
              type="button"
              className="route-error-primary"
              onClick={() => this.setState({ failed: false, kind: null })}
            >
              Try again
            </button>
            <Link className="route-error-secondary" to="/">
              Go Home
            </Link>
          </div>
        </div>
      </div>
    );
  }
}

export default function RouteBoundary({ children }) {
  const { pathname } = useLocation();
  return <RouteErrorBoundary path={pathname}>
    <Suspense fallback={<div className="loading" role="status" data-musicdeck-route-loading>Loading page…</div>}>
      {children}
    </Suspense>
  </RouteErrorBoundary>;
}
