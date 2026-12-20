import PaperBotWorkspacePanel from "../components/chart/right-panel/workspaces/PaperBotWorkspacePanel";
import "./paper-bot-page.css";

export default function PaperBotPage() {
  return <main className="paper-bot-page">
    <header className="paper-bot-page-header">
      <div><div className="paper-bot-page-kicker">ADALINE / STRATEGY MONITOR</div><h1>Paper Bot</h1><p>Independent paper-trading performance and scanner monitoring</p></div>
      <nav aria-label="Trading Terminal navigation">
        <a href="/chart">Chart</a><a href="/scanner">Scanner</a><a href="/paper-bot" aria-current="page">Paper Bot</a><a href="/market-research">Research</a>
      </nav>
    </header>
    <div className="paper-bot-page-content"><PaperBotWorkspacePanel /></div>
  </main>;
}
