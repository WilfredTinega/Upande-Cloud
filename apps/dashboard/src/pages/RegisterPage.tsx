import { FormEvent, useEffect, useRef, useState } from "react";
import { authApi } from "../lib/api";
import { Link, useSearchParams } from "react-router-dom";
import { useAuth } from "../lib/auth";
import { GithubAuthButton } from "../components/GithubAuthButton";
import { PasswordInput } from "../components/PasswordInput";

export function RegisterPage() {
  const { register } = useAuth();
  const [searchParams] = useSearchParams();

  const [firstName, setFirstName] = useState("");
  const [lastName, setLastName] = useState("");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  // One Company field: pick an existing company from the matches to join it,
  // otherwise a new company is created with the typed name.
  const [company, setCompany] = useState("");
  const [selected, setSelected] = useState<{ name: string; slug: string } | null>(null);
  const [matches, setMatches] = useState<{ name: string; slug: string }[]>([]);
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(-1);
  const boxRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const q = company.trim();
    if (selected || q.length < 2) {
      setMatches([]);
      return;
    }
    let cancelled = false;
    const t = setTimeout(() => {
      authApi
        .findCompanies(q)
        .then((r) => {
          if (cancelled) return;
          setMatches(r.companies);
          setActive(-1);
          setOpen(true);
        })
        .catch(() => !cancelled && setMatches([]));
    }, 250);
    return () => {
      cancelled = true;
      clearTimeout(t);
    };
  }, [company, selected]);

  useEffect(() => {
    const close = (e: MouseEvent) => {
      if (!boxRef.current?.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener("mousedown", close);
    return () => document.removeEventListener("mousedown", close);
  }, []);

  function pick(c: { name: string; slug: string }) {
    setSelected(c);
    setCompany(c.name);
    setOpen(false);
  }

  // Typed the exact name of an existing company without picking it: join it.
  const exact = matches.find((m) => m.name.toLowerCase() === company.trim().toLowerCase()) ?? null;
  const joining = selected ?? exact;
  const [done, setDone] = useState<string | null>(null);
  // A failed "Sign up with GitHub" comes back as ?github_error=<message>.
  const [error, setError] = useState<string | null>(() => searchParams.get("github_error"));
  const [submitting, setSubmitting] = useState(false);

  async function handleSubmit(e: FormEvent) {
    e.preventDefault();
    setError(null);
    setSubmitting(true);
    try {
      const message = await register(
        { firstName: firstName.trim(), lastName: lastName.trim() },
        email,
        password,
        joining ? { slug: joining.slug } : { name: company.trim() },
      );
      setDone(message);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Registration failed");
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <div className="min-h-screen flex items-center justify-center bg-brand-50 dark:bg-brand-950 px-4">
      <div className="w-full max-w-sm">
        <div className="mb-8 text-center">
          <img src="/upande-logo.png" alt="Upande" className="mx-auto mb-4 h-16 w-16 rounded-full" />
          <h1 className="text-2xl font-bold text-brand-900 dark:text-brand-50">Upande Cloud</h1>
          <p className="mt-1 text-sm text-brand-600 dark:text-brand-400">Create your account</p>
        </div>

        {done ? (
          <div className="bg-white dark:bg-brand-900 rounded-lg border border-brand-200 dark:border-brand-700 p-6 shadow-sm text-center">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.6} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" className="mx-auto mb-3 h-10 w-10 text-lime-600">
              <circle cx="12" cy="12" r="9" />
              <path d="M12 7v5l3 2" />
            </svg>
            <h2 className="text-base font-semibold text-brand-900 dark:text-brand-50">Waiting for approval</h2>
            <p className="mt-2 text-sm text-brand-600 dark:text-brand-300">{done}</p>
            <Link
              to="/login?fresh=1"
              className="mt-5 inline-block px-4 py-2 rounded bg-brand-700 dark:bg-brand-200 text-white dark:text-brand-900 text-sm font-semibold hover:bg-brand-800 dark:hover:bg-brand-100 transition-colors"
            >
              Back to sign in
            </Link>
          </div>
        ) : (
        <div className="bg-white dark:bg-brand-900 rounded-lg border border-brand-200 dark:border-brand-700 p-6 shadow-sm">
          <form onSubmit={handleSubmit} className="flex flex-col gap-4">
            <div className="grid grid-cols-2 gap-3">
              <div className="flex flex-col gap-1.5 min-w-0">
                <label htmlFor="firstName" className="text-sm font-medium text-brand-700 dark:text-brand-300">
                  First name
                </label>
                <input
                  id="firstName"
                  type="text"
                  required
                  maxLength={50}
                  autoComplete="given-name"
                  value={firstName}
                  onChange={(e) => setFirstName(e.target.value)}
                  className="w-full px-3 py-2 rounded border border-brand-300 dark:border-brand-600 bg-white dark:bg-brand-800 text-brand-900 dark:text-brand-50 text-sm placeholder-brand-400 dark:placeholder-brand-500 focus:outline-none focus:ring-2 focus:ring-brand-500 dark:focus:ring-brand-400 transition-colors"
                  placeholder="Jane"
                />
              </div>
              <div className="flex flex-col gap-1.5 min-w-0">
                <label htmlFor="lastName" className="text-sm font-medium text-brand-700 dark:text-brand-300">
                  Last name
                </label>
                <input
                  id="lastName"
                  type="text"
                  maxLength={50}
                  autoComplete="family-name"
                  value={lastName}
                  onChange={(e) => setLastName(e.target.value)}
                  className="w-full px-3 py-2 rounded border border-brand-300 dark:border-brand-600 bg-white dark:bg-brand-800 text-brand-900 dark:text-brand-50 text-sm placeholder-brand-400 dark:placeholder-brand-500 focus:outline-none focus:ring-2 focus:ring-brand-500 dark:focus:ring-brand-400 transition-colors"
                  placeholder="Doe"
                />
              </div>
            </div>

            <div className="flex flex-col gap-1.5">
              <label htmlFor="email" className="text-sm font-medium text-brand-700 dark:text-brand-300">
                Email
              </label>
              <input
                id="email"
                type="email"
                required
                autoComplete="email"
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                className="px-3 py-2 rounded border border-brand-300 dark:border-brand-600 bg-white dark:bg-brand-800 text-brand-900 dark:text-brand-50 text-sm placeholder-brand-400 dark:placeholder-brand-500 focus:outline-none focus:ring-2 focus:ring-brand-500 dark:focus:ring-brand-400 transition-colors"
                placeholder="you@example.com"
              />
            </div>

            <div className="flex flex-col gap-1.5">
              <label htmlFor="password" className="text-sm font-medium text-brand-700 dark:text-brand-300">
                Password
              </label>
              <PasswordInput
                id="password"
                required
                autoComplete="new-password"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                className="px-3 py-2 rounded border border-brand-300 dark:border-brand-600 bg-white dark:bg-brand-800 text-brand-900 dark:text-brand-50 text-sm placeholder-brand-400 dark:placeholder-brand-500 focus:outline-none focus:ring-2 focus:ring-brand-500 dark:focus:ring-brand-400 transition-colors"
                placeholder="Choose a password"
              />
            </div>

            <div className="flex flex-col gap-1.5" ref={boxRef}>
              <label htmlFor="company" className="text-sm font-medium text-brand-700 dark:text-brand-300">
                Company
              </label>
              <div className="relative">
                <input
                  id="company"
                  type="text"
                  required
                  minLength={2}
                  maxLength={80}
                  autoComplete="off"
                  role="combobox"
                  aria-expanded={open && matches.length > 0}
                  aria-controls="company-matches"
                  aria-autocomplete="list"
                  value={company}
                  onChange={(e) => {
                    setCompany(e.target.value);
                    setSelected(null);
                  }}
                  onFocus={() => matches.length > 0 && setOpen(true)}
                  onKeyDown={(e) => {
                    if (!open || matches.length === 0) return;
                    if (e.key === "ArrowDown") {
                      e.preventDefault();
                      setActive((i) => Math.min(matches.length - 1, i + 1));
                    } else if (e.key === "ArrowUp") {
                      e.preventDefault();
                      setActive((i) => Math.max(0, i - 1));
                    } else if (e.key === "Enter" && active >= 0) {
                      e.preventDefault();
                      pick(matches[active]);
                    } else if (e.key === "Escape") {
                      setOpen(false);
                    }
                  }}
                  className="w-full pr-16 px-3 py-2 rounded border border-brand-300 dark:border-brand-600 bg-white dark:bg-brand-800 text-brand-900 dark:text-brand-50 text-sm placeholder-brand-400 dark:placeholder-brand-500 focus:outline-none focus:ring-2 focus:ring-brand-500 dark:focus:ring-brand-400 transition-colors"
                  placeholder="Acme Corp"
                />
                {company.trim().length >= 2 && (
                  <span
                    className={`absolute right-2 top-1/2 -translate-y-1/2 rounded px-1.5 py-0.5 text-[10px] font-semibold uppercase tracking-wide ${
                      joining
                        ? "bg-lime-100 text-lime-800 dark:bg-lime-900/40 dark:text-lime-300"
                        : "bg-brand-100 text-brand-600 dark:bg-brand-800 dark:text-brand-300"
                    }`}
                  >
                    {joining ? "Join" : "New"}
                  </span>
                )}
                {open && matches.length > 0 && !selected && (
                  <ul
                    id="company-matches"
                    role="listbox"
                    className="absolute left-0 right-0 top-full z-[130] mt-1 max-h-56 overflow-auto rounded border border-brand-200 dark:border-brand-700 bg-white dark:bg-brand-900 py-1 shadow-lg"
                  >
                    {matches.map((m, i) => (
                      <li
                        key={m.slug}
                        role="option"
                        aria-selected={i === active}
                        onMouseDown={(e) => {
                          e.preventDefault();
                          pick(m);
                        }}
                        onMouseEnter={() => setActive(i)}
                        className={`cursor-pointer px-3 py-2 text-sm ${
                          i === active ? "bg-brand-100 dark:bg-brand-800" : ""
                        }`}
                      >
                        <span className="text-brand-900 dark:text-brand-50">{m.name}</span>
                        <span className="ml-2 font-mono text-xs text-brand-600 dark:text-brand-400">{m.slug}</span>
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            </div>

            {error && (
              <p className="text-sm text-red-600 dark:text-red-400 bg-red-50 dark:bg-red-900/20 rounded px-3 py-2 border border-red-200 dark:border-red-800">
                {error}
              </p>
            )}

            <button
              type="submit"
              disabled={submitting}
              className="mt-1 px-4 py-2 rounded bg-brand-700 dark:bg-brand-200 text-white dark:text-brand-900 text-sm font-semibold hover:bg-brand-800 dark:hover:bg-brand-100 disabled:opacity-50 disabled:cursor-not-allowed transition-colors"
            >
              {submitting ? "Creating account..." : "Create account"}
            </button>
          </form>

          {joining && (
            <GithubAuthButton
              mode="signup"
              onError={setError}
              prepare={() => ({ organizationSlug: joining.slug })}
              hint="Your username and verified email come from your GitHub account."
            />
          )}
        </div>
        )}

        <p className="mt-4 text-center text-sm text-brand-600 dark:text-brand-400">
          Already have an account?{" "}
          <Link to="/login?fresh=1" className="text-brand-700 dark:text-brand-300 font-medium hover:underline">
            Sign in
          </Link>
        </p>
      </div>
    </div>
  );
}
