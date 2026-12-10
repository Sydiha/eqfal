import { render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Accounting } from "../components/Accounting";
import i18n from "../i18n";

const row = (id: string, description: string) => ({ id, fiscal_year_id: "year", accounting_date: "2026-10-01", description, reference: null, entry_type: "standard" as const, status: "posted" as const });
function mockApi() {
  vi.stubGlobal("fetch", vi.fn(async (url: string) => {
    if (url === "/api/accounts") return new Response(JSON.stringify({ accounts: [] }));
    if (url === "/api/fiscal-years") return new Response(JSON.stringify({ fiscalYears: [{ id: "year", name: "2026", start_date: "2026-01-01", end_date: "2026-12-31" }] }));
    if (url === "/api/journals") return new Response(JSON.stringify({ journals: [row("a", "Payroll 2026-10"), row("b", "Related party loan given: Beta LLC"), row("c", "Payroll for the October team")] }));
    return new Response(JSON.stringify({ sources: [] }));
  }));
}
const view = () => render(<Accounting canView canCreateChart={false} canEditChart={false} canCreateJournal={false} canEditJournal={false} canPost={false} onUnauthorized={vi.fn()} />);

afterEach(async () => { await i18n.changeLanguage("en"); });

describe("AUD-05 journal descriptions follow the interface language (display only)", () => {
  it("shows Arabic for generated descriptions and leaves a user-entered one untouched", async () => {
    await i18n.changeLanguage("ar");
    window.history.replaceState(null, "", "/?page=accounting&accountingTab=journals");
    mockApi();
    view();
    expect((await screen.findAllByText("رواتب \u20662026-10\u2069")).length).toBeGreaterThan(0);
    expect(screen.getAllByText("طرف ذو علاقة — قرض ممنوح: \u2068Beta LLC\u2069").length).toBeGreaterThan(0);
    expect(screen.getAllByText("Payroll for the October team").length).toBeGreaterThan(0);
    expect(screen.queryByText("Payroll 2026-10")).toBeNull();
  });
  it("keeps the stored English text in English", async () => {
    await i18n.changeLanguage("en");
    window.history.replaceState(null, "", "/?page=accounting&accountingTab=journals");
    mockApi();
    view();
    expect((await screen.findAllByText("Payroll 2026-10")).length).toBeGreaterThan(0);
  });
});
