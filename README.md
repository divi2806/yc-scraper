# Founder Outreach Scraper

Collects public lead data for recent YC companies and recently funded web3 startups, enriches public contact signals, and generates personalized job outreach drafts you can review before sending.

This tool does **not** guess private founder emails or bypass logins. It records only public `mailto:`/page text emails, public company contact emails, founder names, social links, jobs, funding notes, and confidence/source metadata.

## Setup

```bash
npm install
cp config.example.json config.json
```

Edit `config.json` with your email, portfolio, GitHub, LinkedIn, and resume path.

## Run

Small verified run:

```bash
npm run scrape -- --resume "/Users/divyansh/Downloads/divyansh_resume (1).pdf" --max-yc 20 --max-web3 20
```

YC only:

```bash
npm run yc -- --resume "/Users/divyansh/Downloads/divyansh_resume (1).pdf" --max-yc 100
```

Web3 recently funded only:

```bash
npm run web3 -- --max-web3 50
```

Generate drafts from an existing leads JSON:

```bash
npm run drafts -- --leads outputs/latest/leads.json --resume "/Users/divyansh/Downloads/divyansh_resume (1).pdf"
```

Suggest likely founder email patterns without using them as verified contacts:

```bash
npm run scrape -- --years 2025,2026 --max-yc 100 --suggest-emails
```

Suggested emails are written to `suggested_emails` and marked as unverified. The tool also checks email syntax and MX records. `mx_valid_unverified_inbox` means the domain can receive email, not that the exact inbox exists.

## Outputs

Each run writes to `outputs/<timestamp>/` and updates `outputs/latest/`:

- `leads.json`: full structured data.
- `leads.csv`: spreadsheet-friendly lead table.
- `emails/*.md`: readable personalized draft emails.
- `emails/*.eml`: email-client draft files with the resume attached when a resume path is supplied.
- `summary.md`: counts and next steps.

## Notes

- Review every email before sending.
- Keep sending volume low and targeted.
- Prefer roles/jobs listed by the company. Cold founder outreach works best when it is specific and short.
- Use verified public emails first. Rows with no public email still include LinkedIn/X/company/job links for manual outreach.
