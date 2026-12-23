export const NCR_CITIES = [
  "Delhi",
  "Gurugram",
  "Noida",
  "Faridabad",
  "Greater Noida",
] as const;

export type NcrCity = (typeof NCR_CITIES)[number];

export const SOURCES_CATALOG = [
  { id: "google_news", label: "Google News RSS (5 Cities)" },
  { id: "delhi_startup_map", label: "Delhi Startup Map" },
  { id: "delhi_ncr_startup_map", label: "Delhi NCR Startup Map" },
  { id: "delhi_tech_map_vercel", label: "Delhi Tech Map (Open Data)" },
  { id: "indian_startup_map", label: "Indian Startup Map (NCR)" },
  { id: "yc_directory", label: "Y Combinator (Full Dataset)" },
  { id: "mantis", label: "Mantis Delhi NCR" },
  { id: "fundingwatcher", label: "FundingWatcher India" },
  { id: "entrackr", label: "Entrackr" },
  { id: "inc42", label: "Inc42" },
  { id: "yourstory", label: "YourStory" },
  { id: "vc_portfolios", label: "VC Portfolios" },
  { id: "startup_india", label: "Startup India" },
  { id: "devsunite", label: "DevsUnite (Delhi NCR Jobs)" },
  { id: "indianstartupnews", label: "Indian Startup News (Funding)" },
  { id: "startuptalky", label: "StartupTalky (Funding & Roundups)" },
  { id: "growthlist", label: "Growth List (Delhi NCR)" },
  { id: "useastra", label: "Astra (NCR Hiring)" },
  { id: "economictimes", label: "Economic Times Startups" },
  { id: "livemint", label: "LiveMint Tech & Companies" },
  { id: "linkedin_jobs", label: "LinkedIn Live Jobs (NCR)" },
  { id: "unstop_jobs", label: "Unstop NCR Internships" },
  { id: "gullyhire", label: "GullyHire (NCR Internships)" },
  { id: "wellfound", label: "Wellfound (NCR Startups & Interns)" },
  { id: "careerlift", label: "CareerLift (NCR & Remote Internships)" },
  { id: "internshala", label: "Internshala (NCR Tech Interns & Freshers)" },
  { id: "instahyre", label: "Instahyre (NCR Tech Roles)" },
] as const;

export interface FundingEventItem {
  id: string;
  startupId: string;
  stage: string | null;
  amount: string | null;
  announcedAt: string | null;
  investors: string[];
  sourceUrl: string;
  sourceName: string | null;
  collectedAt: string;
}

export interface JobOpeningItem {
  id: string;
  startupId: string;
  title: string;
  roleType: string;
  classification:
    | "verified_active"
    | "recent_announcement"
    | "historical"
    | "potential_signal"
    | string;
  location: string | null;
  url: string | null;
  sourceUrl: string;
  postedDate: string | null;
  discoveredAt: string;
}

export interface StartupItem {
  id: string;
  name: string;
  normalizedName: string;
  domain: string | null;
  cin: string | null;
  website: string | null;
  location: string;
  industry: string | null;
  description: string | null;
  founders: string[];
  fundingStage: string | null;
  fundingAmount: string | null;
  fundingDate: string | null;
  investors: string[];
  careersUrl: string | null;
  operatingStatus: "verified_active" | "inactive" | "unknown" | string;
  sourceUrls: string[];
  fieldSources: Record<
    string,
    { sourceUrl: string; sourceType: string; collectedAt: string }
  > | null;
  lastEnrichedAt: string | null;
  lastEnrichStatus: string | null;
  lastVerifiedAt: string;
  updatedAt: string;
  openings: JobOpeningItem[];
  fundingEvents?: FundingEventItem[];
}

export interface ScoutRunItem {
  id: string;
  sources: string[];
  cities: string[];
  query: string | null;
  status: string;
  itemsDiscovered: number;
  itemsUpserted: number;
  metrics: Record<string, unknown> | null;
  errorSummary: string | null;
  logs: string | null;
  startedAt: string;
  finishedAt: string | null;
}

export interface StartupsResponse {
  startups: StartupItem[];
  total: number;
  facets: {
    locations: { value: string; count: number }[];
    industries: { value: string; count: number }[];
    stages: { value: string; count: number }[];
  };
  recentRuns: ScoutRunItem[];
}

export interface LiveJobItem extends JobOpeningItem {
  startup: {
    id: string;
    name: string;
    website: string | null;
    domain: string | null;
    location: string;
    industry: string | null;
    fundingStage: string | null;
    fundingAmount: string | null;
  };
}

export interface LiveJobsResponse {
  jobs: LiveJobItem[];
  total: number;
  lastJobRun: {
    finishedAt: string | null;
    itemsUpserted: number;
    sources: string[];
  } | null;
}
