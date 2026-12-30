/**
 * Low-speed architectural dot-grid backdrop reserved strictly for the Auth screen.
 * Automatically becomes static under prefers-reduced-motion.
 */
export function AmbientGridBackground() {
  return (
    <div className="auth-ambient-bg" aria-hidden="true">
      <div className="auth-ambient-glow" />
      <div className="auth-ambient-grid" />
    </div>
  );
}
