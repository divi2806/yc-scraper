#!/usr/bin/env node
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import dns from "node:dns/promises";
import * as cheerio from "cheerio";
import pdfParse from "pdf-parse";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");
const execFileAsync = promisify(execFile);
const YC_ALL_URL = "https://yc-oss.github.io/api/companies/all.json";
const YC_COMPANY_BASE = "https://www.ycombinator.com/companies";
const DEFAULT_CONFIG = {
  resumePath: "",
  yourName: "Divyansh",
  yourEmail: "",
  portfolioUrl: "",
  linkedinUrl: "",
  githubUrl: "",
  targetRoles: ["Frontend Engineer", "Backend Engineer", "Full-stack Engineer"],
  batchYears: [2024, 2025, 2026],
  ycOnlyHiring: false,
  ycIndustryKeywords: [],
  web3Keywords: [
    "web3",
    "crypto",
    "blockchain",
    "defi",
    "stablecoin",
    "wallet",
    "solana",
    "ethereum",
    "zk",
    "rollup",
    "token"
  ],
  requestDelayMs: 700,
  maxYcCompanies: 25,
  maxWeb3Companies: 25,
  enrichCompanyWebsites: true,
  suggestEmailPatterns: false
};

const WEB3_SOURCES = [
  {
    name: "ProjectStartups Crypto/Web3",
    url: "https://projectstartups.com/pages/crypto-web3/",
    parser: parseProjectStartups
  },
  {
    name: "CoinCarp Fundraising",
    url: "https://www.coincarp.com/fundraising/",
    parser: parseCoinCarp
  },
  {
    name: "Crypto-Fundraising",
    url: "https://crypto-fundraising.info/",
    parser: parseCryptoFundraising
  }
];

main().catch((error) => {
  console.error(`\n${error.stack || error.message}`);
  process.exitCode = 1;
});

async function main() {
  const { command, flags } = parseArgs(process.argv.slice(2));
  const config = await loadConfig(flags);

  if (command === "check") {
    await checkEnvironment(config);
    return;
  }

  const runDir = await createRunDir();
  const resume = await loadResume(config.resumePath);
  const context = { config, flags, runDir, resume };

  let leads = [];
  if (command === "yc" || command === "all") {
    const ycLeads = await collectYcLeads(context);
    leads.push(...ycLeads);
  }

  if (command === "web3" || command === "all") {
    const web3Leads = await collectWeb3Leads(context);
    leads.push(...web3Leads);
  }

  if (command === "drafts") {
    const leadsPath = mustGetFlag(flags, "leads", "Use --leads outputs/latest/leads.json");
    leads = JSON.parse(await fs.readFile(path.resolve(leadsPath), "utf8"));
  }

  leads = dedupeLeads(leads);
  leads = await validateLeadEmails(leads);
  leads = rankLeads(leads, config);
  await writeOutputs({ runDir, leads, config, resume });
  await updateLatestSymlink(runDir);
  console.log(`\nDone. Wrote ${leads.length} leads and drafts to ${runDir}`);
}

function parseArgs(argv) {
  const knownCommands = new Set(["all", "yc", "web3", "drafts", "check"]);
  let command = "all";
  const flags = {};

  if (argv[0] && knownCommands.has(argv[0])) {
    command = argv.shift();
  }

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (!arg.startsWith("--")) continue;
    const key = arg.slice(2);
    const next = argv[i + 1];
    if (!next || next.startsWith("--")) {
      flags[key] = true;
    } else {
      flags[key] = next;
      i += 1;
    }
  }
  return { command, flags };
}

async function loadConfig(flags) {
  const configPath = path.resolve(flags.config || "config.json");
  let fileConfig = {};
  try {
    fileConfig = JSON.parse(await fs.readFile(configPath, "utf8"));
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }

  const config = { ...DEFAULT_CONFIG, ...fileConfig };
  if (flags.resume) config.resumePath = flags.resume;
  if (flags.name) config.yourName = flags.name;
  if (flags.email) config.yourEmail = flags.email;
  if (flags["max-yc"]) config.maxYcCompanies = Number(flags["max-yc"]);
  if (flags["max-web3"]) config.maxWeb3Companies = Number(flags["max-web3"]);
  if (flags["delay-ms"]) config.requestDelayMs = Number(flags["delay-ms"]);
  if (flags["yc-hiring-only"]) config.ycOnlyHiring = true;
  if (flags["no-site-enrich"]) config.enrichCompanyWebsites = false;
  if (flags["suggest-emails"]) config.suggestEmailPatterns = true;
  if (flags.years) {
    config.batchYears = String(flags.years)
      .split(",")
      .map((year) => Number(year.trim()))
      .filter(Boolean);
  }
  return config;
}

async function checkEnvironment(config) {
  console.log(`Node: ${process.version}`);
  console.log(`Root: ${ROOT}`);
  console.log(`Resume: ${config.resumePath || "(not configured)"}`);
  if (config.resumePath) {
    await fs.access(config.resumePath);
    const resume = await loadResume(config.resumePath);
    console.log(`Resume text chars: ${resume.text.length}`);
    console.log(`Top skills: ${resume.skills.slice(0, 12).join(", ") || "(none detected)"}`);
  }
}

async function createRunDir() {
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const runDir = path.join(ROOT, "outputs", stamp);
  await fs.mkdir(path.join(runDir, "emails"), { recursive: true });
  return runDir;
}

async function loadResume(resumePath) {
  if (!resumePath) {
    return {
      path: "",
      text: "",
      summary: "",
      skills: [],
      projects: [],
      name: "Divyansh",
      email: "",
      links: []
    };
  }

  const absolute = path.resolve(resumePath);
  const buffer = await fs.readFile(absolute);
  const parsed = await pdfParse(buffer).catch((error) => {
    throw new Error(`Could not parse resume PDF at ${absolute}: ${error.message}`);
  });
  const text = normalizeWhitespace(parsed.text || "");
  return summarizeResume({ path: absolute, text });
}

function summarizeResume({ path: resumePath, text }) {
  const email = (text.match(EMAIL_RE) || [])[0] || "";
  const links = unique([
    ...text.matchAll(/https?:\/\/[^\s)]+/gi)
  ].map((match) => cleanUrl(match[0])));
  const name = inferName(text) || "Divyansh";
  const skills = detectSkills(text);
  const projects = extractProjects(text);
  const summary = buildResumeSummary({ text, skills, projects });
  return { path: resumePath, text, summary, skills, projects, name, email, links };
}

function inferName(text) {
  const firstLines = text
    .split(/\n+/)
    .map((line) => line.trim())
    .filter(Boolean)
    .slice(0, 5);
  const candidate = firstLines.find((line) => /divyansh/i.test(line));
  return candidate ? titleCase(candidate.replace(/[^a-z\s]/gi, " ").trim()) : "";
}

function detectSkills(text) {
  const skillList = [
    "React",
    "Next.js",
    "TypeScript",
    "JavaScript",
    "Node.js",
    "Express",
    "PostgreSQL",
    "MongoDB",
    "Redis",
    "GraphQL",
    "REST",
    "Tailwind",
    "Prisma",
    "Docker",
    "AWS",
    "Solana",
    "Rust",
    "Anchor",
    "Ethereum",
    "EVM",
    "Web3.js",
    "ethers.js",
    "Wallet",
    "DeFi",
    "Smart Contracts",
    "Python",
    "Go",
    "Supabase",
    "Firebase"
  ];
  const lower = text.toLowerCase();
  return skillList.filter((skill) => lower.includes(skill.toLowerCase()));
}

function extractProjects(text) {
  const lines = text
    .split(/\n+/)
    .map((line) => line.trim())
    .filter((line) => line.length > 20 && line.length < 180);
  const projectish = lines.filter((line) =>
    /(built|developed|created|implemented|platform|app|protocol|dashboard|backend|frontend|full.?stack|solana|web3|smart contract|api)/i.test(
      line
    )
  );
  return unique(projectish).slice(0, 8);
}

function buildResumeSummary({ text, skills, projects }) {
  const role =
    /full.?stack/i.test(text) ? "full-stack engineer" : /frontend/i.test(text) ? "frontend engineer" : "software engineer";
  const topSkills = skills.slice(0, 7).join(", ");
  const productWork = /smart contract|solana|web3|defi|wallet|blockchain/i.test(text)
    ? " I have built production-grade web apps, APIs, and web3-adjacent systems."
    : " I have built production-grade web apps, APIs, and integrations.";
  return `${role} with product engineering experience${topSkills ? ` across ${topSkills}` : ""}.${productWork}`.trim();
}

async function collectYcLeads({ config, runDir }) {
  console.log("Collecting YC companies...");
  const companies = await fetchJson(YC_ALL_URL);
  const selected = companies
    .filter((company) => config.batchYears.some((year) => String(company.batch || "").includes(String(year))))
    .filter((company) => !config.ycOnlyHiring || company.isHiring)
    .filter((company) => keywordMatch(company, config.ycIndustryKeywords))
    .sort((a, b) => Number(Boolean(b.isHiring)) - Number(Boolean(a.isHiring)) || batchSortValue(b.batch) - batchSortValue(a.batch))
    .slice(0, config.maxYcCompanies);

  console.log(`YC candidates: ${selected.length}`);
  const leads = [];
  const rawDir = path.join(runDir, "raw", "yc");
  await fs.mkdir(rawDir, { recursive: true });

  for (let i = 0; i < selected.length; i += 1) {
    const company = selected[i];
    console.log(`YC ${i + 1}/${selected.length}: ${company.name}`);
    await sleep(config.requestDelayMs);
    const enriched = await enrichYcCompany(company, config).catch((error) => ({
      company,
      founders: [],
      emails: [],
      error: error.message
    }));
    await fs.writeFile(path.join(rawDir, `${safeFile(company.slug || company.name)}.json`), JSON.stringify(enriched, null, 2));
    leads.push(...ycCompanyToLeads(enriched, config));
  }
  return leads;
}

async function enrichYcCompany(company, config) {
  const url = `${YC_COMPANY_BASE}/${company.slug}`;
  const html = await fetchText(url);
  const page = extractYcPageData(html);
  const pageCompany = page?.props?.company || {};
  const publicEmails = extractEmails(html).map((email) => ({
    email,
    source: "YC public page text/mailto",
    confidence: emailConfidence(email, company.website)
  }));
  const mailtos = extractMailtos(html).map((email) => ({
    email,
    source: "YC mailto link",
    confidence: emailConfidence(email, company.website) + 0.1
  }));
  const siteEmails = config.enrichCompanyWebsites ? await enrichWebsiteEmails(pageCompany.website || company.website, config) : [];
  const founders = (pageCompany.founders || []).map((founder) => ({
    name: founder.full_name || "",
    title: founder.title || "Founder",
    bio: founder.founder_bio || "",
    linkedin: founder.linkedin_url || "",
    twitter: founder.twitter_url || "",
    yc_has_email_button: Boolean(founder.has_email)
  }));
  const jobs = (pageCompany.jobPostings || []).map((job) => ({
    title: job.title,
    role: job.roleSpecificType || job.prettyRole || job.role,
    location: job.location,
    minExperience: job.minExperience,
    url: absoluteUrl(job.url, "https://www.ycombinator.com")
  }));

  return {
    source_type: "yc",
    company: {
      name: pageCompany.name || company.name,
      slug: pageCompany.slug || company.slug,
      batch: pageCompany.batch_name || company.batch,
      one_liner: pageCompany.one_liner || company.one_liner,
      description: pageCompany.long_description || company.long_description,
      website: pageCompany.website || company.website,
      yc_url: pageCompany.ycdc_url || company.url || url,
      location: pageCompany.location || company.all_locations,
      industry: company.industry,
      subindustry: company.subindustry,
      team_size: pageCompany.team_size || company.team_size,
      is_hiring: Boolean(company.isHiring || jobs.length),
      linkedin: pageCompany.linkedin_url || "",
      twitter: pageCompany.twitter_url || ""
    },
    founders,
    jobs,
    emails: mergeEmails([...mailtos, ...publicEmails, ...siteEmails]),
    notes: publicEmails.length || mailtos.length ? "Public email found." : "No public founder email found; use social/job links for manual outreach."
  };
}

function extractYcPageData(html) {
  const match = html.match(/data-page="([^"]+)"/);
  if (!match) return null;
  const decoded = decodeHtml(match[1]);
  return JSON.parse(decoded);
}

async function enrichWebsiteEmails(website, config) {
  if (!website) return [];
  const urls = candidateSiteUrls(website);
  const emails = [];
  const baseDomain = getDomain(website);
  for (const url of urls) {
    await sleep(Math.max(150, Math.min(config.requestDelayMs, 500)));
    const html = await fetchText(url, { timeoutMs: 9000 }).catch(() => "");
    if (!html) continue;
    for (const email of extractEmails(html)) {
      if (baseDomain && !sameDomainOrSubdomain(emailDomain(email), baseDomain)) continue;
      emails.push({
        email,
        source: `Company website: ${url}`,
        confidence: emailConfidence(email, baseDomain)
      });
    }
    if (emails.length >= 8) break;
  }
  return mergeEmails(emails);
}

function candidateSiteUrls(website) {
  const base = normalizeUrl(website);
  if (!base) return [];
  const root = new URL(base);
  const origin = root.origin;
  return unique([
    root.href,
    `${origin}/contact`,
    `${origin}/about`,
    `${origin}/careers`,
    `${origin}/jobs`,
    `${origin}/team`
  ]);
}

function ycCompanyToLeads(enriched, config) {
  const founders = enriched.founders.length ? enriched.founders : [{ name: "", title: "Founder", bio: "", linkedin: "", twitter: "" }];
  return founders.map((founder) => {
    const bestEmail = bestEmailForFounder(enriched.emails, founder, enriched.company);
    const suggestedEmails = config.suggestEmailPatterns ? suggestFounderEmails(founder.name, enriched.company.website) : [];
    return normalizeLead({
      source_type: "yc",
      source_name: "Y Combinator",
      company: enriched.company.name,
      batch_or_round: enriched.company.batch,
      founder_name: founder.name,
      founder_title: founder.title,
      founder_bio: founder.bio,
      email: bestEmail?.email || "",
      email_source: bestEmail?.source || "",
      email_confidence: bestEmail ? round(bestEmail.confidence) : 0,
      email_status: bestEmail?.status || "",
      linkedin: founder.linkedin || enriched.company.linkedin,
      twitter: founder.twitter || enriched.company.twitter,
      website: enriched.company.website,
      company_url: enriched.company.yc_url,
      company_description: enriched.company.description || enriched.company.one_liner,
      one_liner: enriched.company.one_liner,
      location: enriched.company.location,
      is_hiring: enriched.company.is_hiring,
      jobs: enriched.jobs,
      public_emails: enriched.emails,
      suggested_emails: suggestedEmails,
      outreach_angle: makeYcAngle(enriched.company, enriched.jobs),
      notes: bestEmail ? `Public email found from ${bestEmail.source}.` : enriched.notes
    });
  });
}

function bestEmailForFounder(emails, founder, company) {
  if (!emails?.length) return null;
  const first = (founder.name || "").split(/\s+/)[0]?.toLowerCase();
  const last = (founder.name || "").split(/\s+/).at(-1)?.toLowerCase();
  const domain = getDomain(company.website);
  return [...emails]
    .map((entry) => {
      let score = entry.confidence || 0;
      const lower = entry.email.toLowerCase();
      if (domain && lower.endsWith(`@${domain}`)) score += 0.2;
      if (first && lower.includes(first)) score += 0.2;
      if (last && last !== first && lower.includes(last)) score += 0.2;
      if (/^(founders?|hello|jobs|careers|team|contact)@/i.test(lower)) score += 0.1;
      return { ...entry, confidence: Math.min(score, 1) };
    })
    .sort((a, b) => b.confidence - a.confidence)[0];
}

function makeYcAngle(company, jobs) {
  const engineeringJob = jobs.find((job) => /(engineer|full.?stack|frontend|backend|software)/i.test(`${job.title} ${job.role}`));
  if (engineeringJob) {
    return `They are hiring for ${engineeringJob.title}; lead with matching full-stack/product engineering experience.`;
  }
  if (/ai|agent|data|infra|developer|api/i.test(`${company.one_liner} ${company.description}`)) {
    return "Position web3/product engineering experience as pragmatic full-stack work: shipping UI, APIs, integrations, and reliable data flows.";
  }
  return "Keep it short and founder-friendly: relevant projects, willingness to own product surfaces, and a clear ask for a role or contract conversation.";
}

async function collectWeb3Leads({ config, runDir }) {
  console.log("Collecting recently funded web3 companies...");
  const rawDir = path.join(runDir, "raw", "web3");
  await fs.mkdir(rawDir, { recursive: true });

  const companies = [];
  for (const source of WEB3_SOURCES) {
    console.log(`Web3 source: ${source.name}`);
    const html = await fetchText(source.url).catch((error) => {
      console.warn(`  skipped ${source.name}: ${error.message}`);
      return "";
    });
    if (!html) continue;
    await fs.writeFile(path.join(rawDir, `${safeFile(source.name)}.html`), html);
    companies.push(...source.parser(html, source));
    await sleep(config.requestDelayMs);
  }

  const selected = dedupeCompanies(companies)
    .filter((company) => keywordMatch(company, config.web3Keywords))
    .slice(0, config.maxWeb3Companies);

  const leads = [];
  for (let i = 0; i < selected.length; i += 1) {
    let company = selected[i];
    console.log(`Web3 ${i + 1}/${selected.length}: ${company.name}`);
    company = await enrichWeb3CompanyDetail(company, config).catch(() => company);
    const siteEmails = config.enrichCompanyWebsites ? await enrichWebsiteEmails(company.website || company.source_url, config) : [];
    const suggestedEmails = config.suggestEmailPatterns
      ? suggestFounderEmails(company.founder_name || "", company.website || company.source_url)
      : [];
    leads.push(
      normalizeLead({
        source_type: "web3_funding",
        source_name: company.source_name,
        company: company.name,
        batch_or_round: company.round || company.amount || "Recently funded",
        founder_name: company.founder_name || "",
        founder_title: company.founder_title || "Founder",
        founder_bio: "",
        email: siteEmails[0]?.email || "",
        email_source: siteEmails[0]?.source || "",
        email_confidence: siteEmails[0] ? round(siteEmails[0].confidence) : 0,
        email_status: siteEmails[0]?.status || "",
        linkedin: company.linkedin || "",
        twitter: company.twitter || "",
        website: company.website || "",
        company_url: company.source_url,
        company_description: company.description,
        one_liner: company.description,
        location: company.location || "",
        is_hiring: false,
        jobs: [],
        public_emails: siteEmails,
        suggested_emails: suggestedEmails,
        outreach_angle: makeWeb3Angle(company),
        funding_date: company.funding_date || "",
        investors: company.investors || "",
        notes: "Recently funded web3 lead. Founder names may require manual enrichment unless listed on the source/company site."
      })
    );
  }
  return leads;
}

function parseProjectStartups(html, source) {
  const $ = cheerio.load(html);
  const leads = [];

  $("article").each((_, el) => {
    const article = $(el);
    const name = normalizeWhitespace(article.find("h3").first().text());
    if (!name) return;
    const href = article.find("a[href]").first().attr("href") || "";
    const spans = article
      .find("span")
      .map((__, span) => normalizeWhitespace($(span).text()))
      .get()
      .filter(Boolean);
    const paragraphs = article
      .find("p")
      .map((__, p) => normalizeWhitespace($(p).text()))
      .get()
      .filter(Boolean);
    const investorLine = paragraphs.find((line) => /^Investors:/i.test(line)) || "";
    const description = paragraphs.find((line) => !/^Investors:/i.test(line)) || "";
    const round = spans.find((span) => /seed|series|strategic|angel|private/i.test(span)) || "";
    const amount = spans.find((span) => /\$/.test(span)) || extractAmount(article.text());
    const fundingDate = spans.find((span) => /^20\d{2}-\d{2}-\d{2}$/.test(span)) || extractDate(article.text());
    const markets = spans.filter((span) => /web3|crypto|blockchain|defi|fintech|saas|enterprise|b2b|ai/i.test(span));
    const location = extractProjectLocation(article.text());
    leads.push({
      name,
      description,
      round: [round, amount].filter(Boolean).join(" · "),
      amount,
      funding_date: fundingDate,
      location: location || extractLocation(article.text()),
      investors: investorLine.replace(/^Investors:\s*/i, ""),
      markets: markets.join(", "),
      source_name: source.name,
      source_url: absoluteUrl(href, source.url),
      website: ""
    });
  });

  if (leads.length) return leads;
  return parseGenericFundingCards($, source);
}

async function enrichWeb3CompanyDetail(company, config) {
  if (!company.source_url || !/projectstartups\.com\/startups\//i.test(company.source_url)) return company;
  await sleep(config.requestDelayMs);
  const html = await fetchText(company.source_url, { timeoutMs: 12000 });
  const $ = cheerio.load(html);
  const schema = $("script[type='application/ld+json']")
    .map((_, el) => $(el).text())
    .get()
    .map((raw) => {
      try {
        return JSON.parse(raw);
      } catch {
        return null;
      }
    })
    .find((item) => item?.url);
  const website =
    schema?.url ||
    $("a")
      .filter((_, el) => /visit website/i.test($(el).text()))
      .first()
      .attr("href") ||
    company.website;
  const investors = normalizeWhitespace(
    $("h2")
      .filter((_, el) => /investors/i.test($(el).text()))
      .parent()
      .find("span")
      .map((_, el) => $(el).text())
      .get()
      .join(", ")
  );
  return {
    ...company,
    website: normalizeUrl(website),
    investors: company.investors || investors,
    description: company.description || $("meta[name='description']").attr("content") || ""
  };
}

function parseCoinCarp(html, source) {
  const $ = cheerio.load(html);
  const leads = parseGenericFundingCards($, source);
  if (leads.length) return leads;

  const text = $("body").text().replace(/\s+/g, " ");
  return splitLikelyFundingRows(text).map((chunk) => ({
    name: extractCompanyName(chunk),
    description: chunk.slice(0, 240),
    round: extractRound(chunk),
    amount: extractAmount(chunk),
    funding_date: extractDate(chunk),
    investors: extractInvestors(chunk),
    source_name: source.name,
    source_url: source.url
  })).filter((lead) => lead.name);
}

function parseCryptoFundraising(html, source) {
  const $ = cheerio.load(html);
  const leads = parseGenericFundingCards($, source);
  if (leads.length) return leads;

  const links = [];
  $("a").each((_, el) => {
    const href = $(el).attr("href") || "";
    const label = normalizeWhitespace($(el).text());
    if (label.length > 1 && /projects?|fundraising|round/i.test(href + " " + label)) {
      links.push({
        name: label.split(/\s{2,}| - | \| /)[0].slice(0, 80),
        description: label,
        source_name: source.name,
        source_url: absoluteUrl(href, source.url),
        round: extractRound(label),
        amount: extractAmount(label),
        funding_date: extractDate(label)
      });
    }
  });
  return links;
}

function parseGenericFundingCards($, source) {
  const leads = [];
  $("article, tr, li, .card, [class*=card], [class*=round], [class*=fund]").each((_, el) => {
    const row = normalizeWhitespace($(el).text());
    if (row.length < 35 || row.length > 900) return;
    if (!/(seed|pre-seed|series|strategic|raised|\$|funding|round)/i.test(row)) return;
    if (!/(crypto|web3|blockchain|defi|stablecoin|wallet|token|ethereum|solana|zk|rollup)/i.test(row)) return;
    const link = $(el).find("a[href]").first();
    const href = link.attr("href") || "";
    leads.push({
      name: normalizeWhitespace(link.text()) || extractCompanyName(row),
      description: row.slice(0, 300),
      round: extractRound(row),
      amount: extractAmount(row),
      funding_date: extractDate(row),
      investors: extractInvestors(row),
      source_name: source.name,
      source_url: href ? absoluteUrl(href, source.url) : source.url,
      website: href && !href.includes(source.url) && /^https?:\/\//.test(href) ? href : ""
    });
  });
  return leads.filter((lead) => lead.name && lead.name.length <= 80).slice(0, 80);
}

function splitLikelyFundingRows(text) {
  return text
    .split(/(?=(?:[A-Z][A-Za-z0-9.&-]+\s){1,4}(?:Raises|Raised|Seed|Pre-Seed|Series|Strategic|\$))/)
    .map((chunk) => chunk.trim())
    .filter((chunk) => chunk.length > 40 && chunk.length < 700);
}

function makeWeb3Angle(company) {
  const words = `${company.description} ${company.round}`.toLowerCase();
  if (/solana|wallet|stablecoin|payment|defi/.test(words)) {
    return "Lead with web3 domain fluency plus production app work: wallet flows, APIs, integrations, and user-facing polish.";
  }
  if (/infra|developer|api|zk|rollup|data/.test(words)) {
    return "Lead with backend/full-stack systems work and ability to turn complex protocol or data products into usable developer-facing tools.";
  }
  return "Lead with web3 context, but frame the value as shipping frontend, backend, and full-stack product work for a recently funded team.";
}

async function writeOutputs({ runDir, leads, config, resume }) {
  const emailsDir = path.join(runDir, "emails");
  await fs.writeFile(path.join(runDir, "leads.json"), JSON.stringify(leads, null, 2));
  await fs.writeFile(path.join(runDir, "leads.csv"), toCsv(leads.map(flattenLeadForCsv)));

  const resumeAttachment = resume.path
    ? {
        filename: path.basename(resume.path),
        base64: (await fs.readFile(resume.path)).toString("base64").replace(/(.{76})/g, "$1\n")
      }
    : null;
  const drafts = leads.map((lead, index) => makeDraftEmail({ lead, config, resume, resumeAttachment, index }));
  for (const draft of drafts) {
    const base = safeFile(`${String(draft.index + 1).padStart(3, "0")}-${draft.lead.company}-${draft.lead.founder_name || "founder"}`);
    await fs.writeFile(path.join(emailsDir, `${base}.md`), draft.markdown);
    await fs.writeFile(path.join(emailsDir, `${base}.eml`), draft.eml);
  }

  await fs.writeFile(path.join(runDir, "summary.md"), makeSummary({ leads, config, resume }));
}

function makeDraftEmail({ lead, config, resume, resumeAttachment, index }) {
  const toName = lead.founder_name || "there";
  const firstName = toName === "there" ? "there" : toName.split(/\s+/)[0];
  const role = chooseRole(lead, config);
  const subject = `${role} interest - ${config.yourName || resume.name || "Divyansh"}`;
  const resumeLine = resume.summary || "I have shipped full-stack product work with web3 context and can move across frontend, backend, and integrations.";
  const companyLine = lead.one_liner || lead.company_description || "what you are building";
  const jobLine = lead.jobs?.[0]
    ? `I saw you are hiring for ${lead.jobs[0].title}${lead.jobs[0].location ? ` in ${lead.jobs[0].location}` : ""}.`
    : `I noticed ${lead.company} is ${lead.batch_or_round ? `${lead.batch_or_round} and ` : ""}building ${companyLine}.`;
  const web3Line = /web3|crypto|blockchain|defi|solana|wallet|token|stablecoin/i.test(`${lead.company_description} ${resume.text}`)
    ? "My strongest edge is translating web3-heavy work into normal product engineering: clean UI, reliable APIs, integrations, data flows, and fast iteration with founders."
    : "My strongest edge is moving quickly across frontend, backend, integrations, and product details without needing a lot of hand-holding.";

  const links = [
    config.portfolioUrl && `Portfolio: ${config.portfolioUrl}`,
    config.githubUrl && `GitHub: ${config.githubUrl}`,
    config.linkedinUrl && `LinkedIn: ${config.linkedinUrl}`
  ].filter(Boolean);
  const contact = [config.yourEmail || resume.email, ...links].filter(Boolean).join("\n");

  const body = [
    `Hi ${firstName},`,
    "",
    jobLine,
    "",
    `I am ${config.yourName || resume.name || "Divyansh"}, a ${resumeLine}`,
    "",
    web3Line,
    "",
    `A few things I could help ${lead.company} with quickly:`,
    "- build and polish production React/Next.js interfaces",
    "- wire backend APIs, data models, auth, and third-party integrations",
    "- own ambiguous founder-led product work end to end",
    "",
    "I attached my resume. Would you be open to a quick chat about engineering roles or contract-to-full-time work?",
    "",
    "Best,",
    config.yourName || resume.name || "Divyansh",
    contact ? `\n${contact}` : ""
  ].join("\n");

  const metadata = [
    `To: ${lead.email || "(no public email found - use LinkedIn/X/job link manually)"}`,
    `Subject: ${subject}`,
    `Company: ${lead.company}`,
    `Founder: ${lead.founder_name || "(unknown)"}`,
    `Source: ${lead.source_name} ${lead.company_url}`,
    `Email source: ${lead.email_source || "(none)"}`,
    `Email status: ${lead.email_status || "(none)"}`,
    `Confidence: ${lead.email_confidence || 0}`,
    `Suggested guesses: ${
      lead.suggested_emails?.length
        ? lead.suggested_emails.map((entry) => `${entry.email} [${entry.status}]`).join(", ")
        : "(none)"
    }`,
    `Angle: ${lead.outreach_angle || ""}`
  ].join("\n");

  const markdown = `${metadata}\n\n---\n\n${body}\n`;
  const eml = makeEml({ to: lead.email, subject, body, config, resume, resumeAttachment });
  return { index, lead, subject, markdown, eml };
}

function makeEml({ to, subject, body, config, resume, resumeAttachment }) {
  const from = config.yourEmail || resume.email || "";
  const boundary = `----founder-outreach-${Date.now()}-${Math.random().toString(36).slice(2)}`;
  const headers = [
    from ? `From: ${mimeWord(config.yourName || resume.name || "Divyansh")} <${from}>` : "",
    to ? `To: ${to}` : "",
    `Subject: ${mimeHeader(subject)}`,
    "MIME-Version: 1.0",
    `Content-Type: multipart/mixed; boundary="${boundary}"`
  ].filter(Boolean);

  const parts = [
    `--${boundary}`,
    "Content-Type: text/plain; charset=utf-8",
    "Content-Transfer-Encoding: 8bit",
    "",
    body
  ];

  if (resumeAttachment) {
    parts.push(
      `--${boundary}`,
      `Content-Type: application/pdf; name="${resumeAttachment.filename}"`,
      "Content-Transfer-Encoding: base64",
      `Content-Disposition: attachment; filename="${resumeAttachment.filename}"`,
      "",
      resumeAttachment.base64
    );
  }

  parts.push(`--${boundary}--`, "");
  return `${headers.join("\n")}\n\n${parts.join("\n")}`;
}

function makeSummary({ leads, config, resume }) {
  const withEmail = leads.filter((lead) => lead.email).length;
  const yc = leads.filter((lead) => lead.source_type === "yc").length;
  const web3 = leads.filter((lead) => lead.source_type === "web3_funding").length;
  const top = leads.slice(0, 15).map((lead, index) => {
    const contact = lead.email || lead.linkedin || lead.twitter || lead.company_url;
    return `${index + 1}. ${lead.company}${lead.founder_name ? ` - ${lead.founder_name}` : ""}: ${contact}`;
  });

  return [
    "# Outreach Run Summary",
    "",
    `- Total leads: ${leads.length}`,
    `- YC founder rows: ${yc}`,
    `- Web3 funding rows: ${web3}`,
    `- Leads with public email: ${withEmail}`,
    `- Resume parsed: ${resume.path || "(none)"}`,
    `- Target roles: ${config.targetRoles.join(", ")}`,
    "",
    "## Highest Priority",
    "",
    ...top,
    "",
    "## Sending Guidance",
    "",
    "- Review every draft before sending.",
    "- Send in small batches and personalize the first paragraph when a company is especially relevant.",
    "- For rows without public email, use the LinkedIn/X/job links manually rather than guessing addresses."
  ].join("\n");
}

function flattenLeadForCsv(lead) {
  return {
    priority_score: lead.priority_score,
    source_type: lead.source_type,
    source_name: lead.source_name,
    company: lead.company,
    founder_name: lead.founder_name,
    founder_title: lead.founder_title,
    email: lead.email,
    email_source: lead.email_source,
    email_confidence: lead.email_confidence,
    email_status: lead.email_status,
    suggested_emails: lead.suggested_emails?.map((entry) => `${entry.email} (${entry.status})`).join("; "),
    linkedin: lead.linkedin,
    twitter: lead.twitter,
    website: lead.website,
    company_url: lead.company_url,
    batch_or_round: lead.batch_or_round,
    is_hiring: lead.is_hiring,
    location: lead.location,
    description: lead.one_liner || lead.company_description,
    outreach_angle: lead.outreach_angle,
    funding_date: lead.funding_date,
    investors: lead.investors,
    notes: lead.notes
  };
}

function normalizeLead(lead) {
  return {
    priority_score: 0,
    source_type: lead.source_type || "",
    source_name: lead.source_name || "",
    company: lead.company || "",
    batch_or_round: lead.batch_or_round || "",
    founder_name: lead.founder_name || "",
    founder_title: lead.founder_title || "",
    founder_bio: lead.founder_bio || "",
    email: lead.email || "",
    email_source: lead.email_source || "",
    email_confidence: Number(lead.email_confidence || 0),
    email_status: lead.email_status || "",
    linkedin: lead.linkedin || "",
    twitter: lead.twitter || "",
    website: lead.website || "",
    company_url: lead.company_url || "",
    company_description: lead.company_description || "",
    one_liner: lead.one_liner || "",
    location: lead.location || "",
    is_hiring: Boolean(lead.is_hiring),
    jobs: lead.jobs || [],
    public_emails: lead.public_emails || [],
    suggested_emails: lead.suggested_emails || [],
    outreach_angle: lead.outreach_angle || "",
    funding_date: lead.funding_date || "",
    investors: lead.investors || "",
    notes: lead.notes || ""
  };
}

function rankLeads(leads, config) {
  return leads
    .map((lead) => {
      let score = 0;
      if (lead.email) score += 30 + lead.email_confidence * 20;
      if (/mx_valid|domain_valid/i.test(lead.email_status)) score += 5;
      if (!lead.email && lead.suggested_emails?.some((entry) => /mx_valid/i.test(entry.status))) score += 6;
      if (lead.is_hiring) score += 25;
      if (lead.jobs?.some((job) => /(engineer|frontend|backend|full.?stack|software)/i.test(`${job.title} ${job.role}`))) score += 20;
      if (/web3|crypto|blockchain|defi|solana|wallet|stablecoin/i.test(`${lead.company_description} ${lead.one_liner}`)) score += 12;
      if (config.batchYears.some((year) => String(lead.batch_or_round).includes(String(year)))) score += 8;
      if (lead.linkedin || lead.twitter) score += 5;
      return { ...lead, priority_score: round(score) };
    })
    .sort((a, b) => b.priority_score - a.priority_score);
}

function dedupeLeads(leads) {
  const seen = new Set();
  const result = [];
  for (const lead of leads) {
    const key = `${lead.source_type}|${lead.company}|${lead.founder_name}|${lead.email}`.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(lead);
  }
  return result;
}

function dedupeCompanies(companies) {
  const seen = new Set();
  const result = [];
  for (const company of companies) {
    const name = normalizeWhitespace(company.name || "");
    if (!name) continue;
    const key = name.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    result.push({ ...company, name });
  }
  return result;
}

async function fetchJson(url) {
  return JSON.parse(await fetchText(url));
}

async function fetchText(url, options = {}) {
  const timeoutMs = options.timeoutMs || 20000;
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);
  try {
    try {
      const response = await fetch(url, {
        headers: {
          "user-agent": "founder-outreach-scraper/0.1 (+reviewed personal outreach)",
          accept: "text/html,application/json;q=0.9,*/*;q=0.8"
        },
        signal: controller.signal
      });
      if (!response.ok) throw new Error(`${response.status} ${response.statusText} for ${url}`);
      return await response.text();
    } catch (error) {
      return await fetchTextWithCurl(url, timeoutMs, error);
    }
  } finally {
    clearTimeout(timeout);
  }
}

async function fetchTextWithCurl(url, timeoutMs, originalError) {
  const seconds = Math.max(3, Math.ceil(timeoutMs / 1000));
  try {
    const { stdout } = await execFileAsync(
      "curl",
      [
        "-L",
        "-sS",
        "--max-time",
        String(seconds),
        "-A",
        "founder-outreach-scraper/0.1 (+reviewed personal outreach)",
        url
      ],
      { maxBuffer: 30 * 1024 * 1024 }
    );
    return stdout;
  } catch (curlError) {
    curlError.message = `${curlError.message}; fetch fallback failed after original error: ${originalError.message}`;
    throw curlError;
  }
}

const EMAIL_RE = /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi;

function extractEmails(text) {
  return unique((text.match(EMAIL_RE) || []).map((email) => cleanEmail(decodeHtml(email)))).filter(isUsefulEmail);
}

function extractMailtos(html) {
  return unique([...html.matchAll(/mailto:([^"'?#<\s]+)/gi)].map((match) => cleanEmail(decodeURIComponent(match[1])))).filter(
    isUsefulEmail
  );
}

async function validateLeadEmails(leads) {
  const mxCache = new Map();
  const result = [];
  for (const lead of leads) {
    const emailStatus = lead.email ? await validateEmailAddress(lead.email, mxCache) : "";
    const publicEmails = [];
    for (const entry of lead.public_emails || []) {
      publicEmails.push({
        ...entry,
        status: entry.status || (entry.email ? await validateEmailAddress(entry.email, mxCache) : "")
      });
    }
    const suggestedEmails = [];
    for (const entry of lead.suggested_emails || []) {
      suggestedEmails.push({
        ...entry,
        status:
          entry.status && entry.status !== "not_checked"
            ? entry.status
            : entry.email
              ? await validateEmailAddress(entry.email, mxCache)
              : ""
      });
    }
    result.push({
      ...lead,
      email_status: emailStatus || lead.email_status,
      public_emails: publicEmails,
      suggested_emails: suggestedEmails
    });
  }
  return result;
}

async function validateEmailAddress(email, mxCache) {
  if (!EMAIL_RE.test(email)) {
    EMAIL_RE.lastIndex = 0;
    return "invalid_syntax";
  }
  EMAIL_RE.lastIndex = 0;
  const domain = emailDomain(email);
  if (!domain) return "invalid_syntax";
  const mx = await hasMx(domain, mxCache);
  if (mx === true) return "mx_valid_unverified_inbox";
  if (mx === false) return "no_mx";
  return "mx_unknown";
}

async function hasMx(domain, mxCache) {
  if (mxCache.has(domain)) return mxCache.get(domain);
  try {
    const records = await dns.resolveMx(domain);
    const ok = records.some((record) => record.exchange);
    mxCache.set(domain, ok);
    return ok;
  } catch {
    try {
      await dns.resolve4(domain);
      mxCache.set(domain, "unknown");
      return "unknown";
    } catch {
      mxCache.set(domain, false);
      return false;
    }
  }
}

function cleanEmail(email) {
  return email.toLowerCase().replace(/^mailto:/, "").replace(/[).,;:'"]+$/, "");
}

function isUsefulEmail(email) {
  if (!email || email.length > 120) return false;
  return !/(example\.com|domain\.com|email\.com|sentry|w3\.org|schema\.org|png@|jpg@)/i.test(email);
}

function emailConfidence(email, websiteOrDomain) {
  const domain = getDomain(websiteOrDomain);
  let score = 0.45;
  if (/^(founders?|jobs|careers|hiring|hello|contact|team|work|info)@/i.test(email)) score += 0.2;
  if (domain && email.endsWith(`@${domain}`)) score += 0.25;
  if (/gmail\.com|outlook\.com|proton\.me|hey\.com/i.test(email)) score -= 0.15;
  return Math.max(0.1, Math.min(1, score));
}

function mergeEmails(entries) {
  const byEmail = new Map();
  for (const entry of entries) {
    if (!entry?.email || !isUsefulEmail(entry.email)) continue;
    const email = cleanEmail(entry.email);
    const current = byEmail.get(email);
    if (!current || (entry.confidence || 0) > current.confidence) {
      byEmail.set(email, { ...entry, email, confidence: round(entry.confidence || 0.3) });
    }
  }
  return [...byEmail.values()].sort((a, b) => b.confidence - a.confidence);
}

function suggestFounderEmails(founderName, website) {
  const domain = getDomain(website);
  if (!domain || !founderName) return [];
  const parts = founderName
    .toLowerCase()
    .replace(/[^a-z\s-]/g, " ")
    .split(/[\s-]+/)
    .filter(Boolean);
  if (!parts.length) return [];
  const first = parts[0];
  const last = parts.at(-1);
  const initial = first[0];
  const patterns = unique([
    first,
    last !== first ? last : "",
    last !== first ? `${first}.${last}` : "",
    last !== first ? `${first}${last}` : "",
    last !== first ? `${initial}${last}` : "",
    last !== first ? `${first}${last[0]}` : ""
  ]);
  return patterns.map((local) => ({
    email: `${local}@${domain}`,
    source: "pattern_suggestion_unverified",
    status: "",
    confidence: 0.15
  }));
}

function keywordMatch(item, keywords) {
  if (!keywords?.length) return true;
  const haystack = JSON.stringify(item).toLowerCase();
  return keywords.some((keyword) => haystack.includes(String(keyword).toLowerCase()));
}

function chooseRole(lead, config) {
  const text = `${lead.jobs?.map((job) => `${job.title} ${job.role}`).join(" ")} ${lead.company_description}`.toLowerCase();
  if (/frontend|react|ui/.test(text)) return "Frontend Engineer";
  if (/backend|api|infra|data|platform/.test(text)) return "Backend Engineer";
  return config.targetRoles?.[2] || "Full-stack Engineer";
}

function toCsv(rows) {
  if (!rows.length) return "";
  const headers = Object.keys(rows[0]);
  const lines = [headers.join(",")];
  for (const row of rows) {
    lines.push(headers.map((header) => csvCell(row[header])).join(","));
  }
  return `${lines.join("\n")}\n`;
}

function csvCell(value) {
  const normalized = Array.isArray(value) || typeof value === "object" ? JSON.stringify(value ?? "") : String(value ?? "");
  return `"${normalized.replace(/"/g, '""')}"`;
}

function normalizeWhitespace(value) {
  return String(value || "").replace(/\u00a0/g, " ").replace(/[ \t]+/g, " ").replace(/\n{3,}/g, "\n\n").trim();
}

function unique(values) {
  return [...new Set(values.filter(Boolean))];
}

function safeFile(value) {
  return String(value || "item")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 120);
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function normalizeUrl(url) {
  if (!url) return "";
  try {
    return new URL(url.startsWith("http") ? url : `https://${url}`).href;
  } catch {
    return "";
  }
}

function absoluteUrl(url, base) {
  if (!url) return "";
  try {
    return new URL(url, base).href;
  } catch {
    return url;
  }
}

function cleanUrl(url) {
  return String(url).replace(/[),.]+$/, "");
}

function getDomain(urlOrDomain) {
  if (!urlOrDomain) return "";
  try {
    const hostname = urlOrDomain.includes("://") ? new URL(urlOrDomain).hostname : urlOrDomain;
    return hostname.replace(/^www\./, "").toLowerCase();
  } catch {
    return String(urlOrDomain).replace(/^www\./, "").toLowerCase();
  }
}

function emailDomain(email) {
  return String(email || "").split("@").at(-1)?.toLowerCase() || "";
}

function sameDomainOrSubdomain(candidate, baseDomain) {
  const normalizedCandidate = getDomain(candidate);
  const normalizedBase = getDomain(baseDomain);
  return normalizedCandidate === normalizedBase || normalizedCandidate.endsWith(`.${normalizedBase}`);
}

function decodeHtml(value) {
  return String(value || "")
    .replace(/&quot;/g, '"')
    .replace(/&#x27;/g, "'")
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&#(\d+);/g, (_, code) => String.fromCharCode(Number(code)))
    .replace(/&#x([0-9a-f]+);/gi, (_, code) => String.fromCharCode(parseInt(code, 16)));
}

function batchSortValue(batch) {
  const text = String(batch || "");
  const year = Number(text.match(/20\d{2}/)?.[0] || 0);
  const season = /fall/i.test(text) ? 3 : /summer/i.test(text) ? 2 : /winter/i.test(text) ? 1 : 0;
  return year * 10 + season;
}

function round(value) {
  return Math.round(Number(value || 0) * 100) / 100;
}

function titleCase(value) {
  return value.replace(/\b[a-z]/g, (letter) => letter.toUpperCase());
}

function sentenceAfterName(chunk, name) {
  return normalizeWhitespace(chunk.replace(name, "")).split(/(?<=[.!?])\s+/)[0]?.slice(0, 220) || "";
}

function extractRound(text) {
  return text.match(/\b(Pre-Seed|Pre Seed|Seed|Series [A-Z]\d?|Strategic|Angel|Private|Bridge|Extended Seed)\b/i)?.[0] || "";
}

function extractAmount(text) {
  return text.match(/\$\s?\d+(?:\.\d+)?\s?(?:M|B|K|million|billion)?/i)?.[0] || "";
}

function extractDate(text) {
  return (
    text.match(/\b(?:20\d{2}-\d{2}-\d{2}|(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*\.?\s+\d{1,2},?\s+20\d{2}|20\d{2}-\d{2})\b/i)?.[0] ||
    ""
  );
}

function extractLocation(text) {
  return text.match(/\b(?:San Francisco|New York|London|Singapore|Seoul|Dubai|Berlin|Paris|Bangalore|Bengaluru|Remote)[^.$,;]*/i)?.[0] || "";
}

function extractProjectLocation(text) {
  const spaced = String(text || "").replace(/([a-z0-9])([A-Z])/g, "$1 $2");
  return (
    spaced.match(
      /\b(?:New York City, New York, United States|New York, New York, United States|San Francisco, California, United States|London, England, United Kingdom|Seoul, South Korea|Singapore|Dubai, United Arab Emirates)\b/i
    )?.[0] ||
    spaced.match(/\b[A-Z][A-Za-z .-]+,\s+[A-Z][A-Za-z .-]+,\s+(?:United States|United Kingdom|South Korea|Singapore|Germany|France|India)\b/)?.[0] ||
    extractLocation(spaced)
  );
}

function extractInvestors(text) {
  const match = text.match(/Investors?:?\s+(.{3,180})/i);
  return match ? match[1].split(/ Funding Date| Round| Amount/i)[0].trim() : "";
}

function extractCompanyName(text) {
  const cleaned = normalizeWhitespace(text);
  const beforeRaised = cleaned.split(/\b(?:Raises|Raised|Seed|Pre-Seed|Series|Strategic|\$)\b/i)[0].trim();
  return beforeRaised.split(/\s+/).slice(0, 4).join(" ").replace(/[^A-Za-z0-9 .&-]/g, "").trim();
}

function findCompanyWebsite($, name) {
  const lower = name.toLowerCase();
  let found = "";
  $("a[href]").each((_, el) => {
    if (found) return;
    const text = normalizeWhitespace($(el).text()).toLowerCase();
    const href = $(el).attr("href") || "";
    if (text.includes(lower) && /^https?:\/\//.test(href) && !/projectstartups|linkedin|twitter|x\.com/.test(href)) {
      found = href;
    }
  });
  return found;
}

function mimeHeader(value) {
  return /[^\x00-\x7F]/.test(value) ? `=?UTF-8?B?${Buffer.from(value).toString("base64")}?=` : value;
}

function mimeWord(value) {
  return mimeHeader(value);
}

function mustGetFlag(flags, key, message) {
  if (!flags[key]) throw new Error(message);
  return flags[key];
}

async function updateLatestSymlink(runDir) {
  const latest = path.join(ROOT, "outputs", "latest");
  await fs.rm(latest, { force: true, recursive: true }).catch(() => {});
  try {
    await fs.symlink(runDir, latest, "dir");
  } catch {
    await fs.cp(runDir, latest, { recursive: true });
  }
}
