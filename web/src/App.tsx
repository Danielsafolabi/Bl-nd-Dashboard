import { useCallback, useEffect, useState } from "react";
import Spinner from "@cloudscape-design/components/spinner";
import Dashboard from "./Dashboard";
import Login from "./Login";
import { api } from "./api";

export default function App() {
  const [user, setUser] = useState<string | null | undefined>(undefined); // undefined = checking

  useEffect(() => {
    api.me().then((u) => setUser(u.username)).catch(() => setUser(null));
  }, []);

  const onAuthLost = useCallback(() => setUser(null), []);
  const signOut = async () => {
    await api.logout().catch(() => {});
    setUser(null);
  };

  if (user === undefined) return <div style={{ padding: 40 }}><Spinner size="large" /></div>;
  if (user === null) return <Login onLogin={setUser} />;

  return (
    <>
      <header className="bl-header">
        <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
          <div className="bl-logo bl-display" aria-hidden="true">B!</div>
          <span className="bl-display" style={{ fontWeight: 700, fontSize: 20 }}>Bl!nd</span>
        </div>
        <span style={{ fontSize: 14, fontWeight: 600, color: "#2563eb" }}>Monitoring</span>
        <div style={{ flexGrow: 1 }} />
        <span style={{ fontSize: 14, color: "#475569" }}>{user}</span>
        <button className="bl-btn" onClick={signOut}>Sign out</button>
      </header>
      <Dashboard onAuthLost={onAuthLost} />
    </>
  );
}
