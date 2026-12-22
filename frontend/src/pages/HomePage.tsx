import { ConnectionPanel } from '../components/ConnectionPanel'

/** The one page of the app: the panels build up from connecting to inserting. */
export function HomePage() {
  return (
    <main className="home-page">
      <header className="page-header">
        <h1>insertmendix</h1>
        <p>Connect to a Mendix database and pick an entity to work with.</p>
      </header>
      <ConnectionPanel />
    </main>
  )
}
