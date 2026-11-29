/**
 * Fictional example sites, one per assistant template, for the demo gallery
 * (`pnpm seed --demo-gallery`, then /demo). Each has a small knowledge base and
 * a few evaluation questions, so every use case can be tried and measured.
 */
export interface DemoSite {
  /** The assistant template it shows. */
  template: string;
  brand: string;
  /** The kind of site, shown in the gallery's switcher. */
  kind: string;
  nav: string[];
  headline: string;
  lead: string;
  accent: string;
  docs: { slug: string; title: string; content: string }[];
  evals: { question: string; mustInclude: string[] }[];
}

export const DEMO_SITES: DemoSite[] = [
  {
    template: "customer-support",
    brand: "Acme Cloud",
    kind: "SaaS help center",
    nav: ["Product", "Pricing", "Help center"],
    headline: "File sharing for teams",
    lead: "Store, share and sync files across your team, with plans for every size.",
    accent: "#2563eb",
    docs: [
      {
        slug: "plans-billing",
        title: "Plans and billing",
        content: `# Plans and billing

## Plans
Acme Cloud has three plans: Free (5 GB, up to 3 users), Team (1 TB, 9 euro per user per month) and Business (unlimited storage, 18 euro per user per month, includes single sign-on).

## Changing your plan
Owners can change the plan under Settings > Billing > Change plan. An upgrade starts immediately and is charged pro rata. A downgrade starts at the next billing date.

## Invoices
Invoices are emailed to the billing contact and can be downloaded under Settings > Billing > Invoices.

## Refunds
Annual plans can be refunded within 14 days of purchase. Monthly plans are not refunded, but you can cancel at any time.`,
      },
      {
        slug: "account-sign-in",
        title: "Account and sign-in",
        content: `# Account and sign-in

## Forgot your password
On the sign-in page, choose "Forgot password" and enter your email. The reset link is valid for 1 hour.

## Two-step verification
Turn it on under Profile > Security. You can use an authenticator app or a security key. Keep your recovery codes in a safe place.

## Locked account
After 10 failed sign-in attempts the account is locked for 30 minutes. If you still cannot sign in, contact support.

## Single sign-on
Single sign-on (SAML and OpenID Connect) is available on the Business plan.`,
      },
      {
        slug: "sync-troubleshooting",
        title: "Fixing sync problems",
        content: `# Fixing sync problems

## Check the service status
Current incidents are listed on status.acmecloud.example.

## Files that do not sync
Make sure the desktop app is up to date and you are signed in. Files larger than 50 GB and file names with the characters < > : " | ? * do not sync.

## Pause and resume
Pausing and resuming sync from the app menu solves most temporary problems.`,
      },
    ],
    evals: [
      { question: "How much does the Team plan cost?", mustInclude: ["9"] },
      { question: "How many days do I have to ask for a refund on an annual plan?", mustInclude: ["14"] },
      { question: "Which plan includes single sign-on?", mustInclude: ["Business"] },
    ],
  },
  {
    template: "online-store",
    brand: "Pebble & Pine",
    kind: "Online store",
    nav: ["New in", "Home", "Kitchen", "Sale"],
    headline: "Things for a calmer home",
    lead: "Ceramics, linen and kitchenware, made to last.",
    accent: "#0f766e",
    docs: [
      {
        slug: "shipping",
        title: "Shipping and delivery",
        content: `# Shipping and delivery

## Delivery times
Orders placed before 2 pm on a working day leave our warehouse the same day. Delivery takes 2 to 4 working days in the EU and 5 to 8 working days elsewhere.

## Costs
Shipping is free on orders over 50 euro in the EU. Otherwise it costs 4.90 euro in the EU and 14.90 euro outside the EU.

## Tracking
You receive a tracking link by email when the parcel leaves the warehouse.`,
      },
      {
        slug: "returns",
        title: "Returns and refunds",
        content: `# Returns and refunds

## Return period
You can return items within 30 days of delivery, unused and in their original packaging. Sale items can be returned too.

## How to return
Start a return from your account under Orders > Return items, print the free return label and drop the parcel at any partner point.

## Refunds
The refund is made to your original payment method within 5 working days after we receive the parcel.`,
      },
      {
        slug: "payments-orders",
        title: "Payments and orders",
        content: `# Payments and orders

## Payment methods
We accept credit and debit cards, PayPal, Apple Pay and Google Pay.

## Changing or cancelling an order
You can change or cancel an order within 1 hour of placing it, from the confirmation email. After that it is already being packed.

## Gift cards
Gift cards are valid for 2 years and can be used for any product.`,
      },
    ],
    evals: [
      { question: "Is shipping free?", mustInclude: ["50"] },
      { question: "How many days do I have to return an item?", mustInclude: ["30"] },
      { question: "Can I pay with PayPal?", mustInclude: ["PayPal"] },
    ],
  },
  {
    template: "developer-docs",
    brand: "Relay API",
    kind: "Developer documentation",
    nav: ["Docs", "API reference", "Changelog", "Status"],
    headline: "Messaging API for developers",
    lead: "Send email, SMS and push notifications with one API.",
    accent: "#7c3aed",
    docs: [
      {
        slug: "authentication",
        title: "Authentication",
        content: `# Authentication

## API keys
Create API keys in the dashboard under Developers > API keys. Keys starting with rk_test_ work only in test mode; keys starting with rk_live_ send real messages.

## Authenticating requests
To authenticate a request, send the key in the Authorization header: \`Authorization: Bearer rk_live_...\`. Requests without a valid key get the error 401 unauthorized.

## Rotating keys
Create a new key, deploy it, then revoke the old one. A revoked key stops working within 60 seconds.`,
      },
      {
        slug: "rate-limits",
        title: "Rate limits",
        content: `# Rate limits

## Limits
Each account can make 100 requests per second in live mode and 25 requests per second in test mode.

## When you hit the limit
The API answers with status 429 and a Retry-After header that says how many seconds to wait. Retry with exponential backoff.

## Bulk sending
Use POST /v1/batches to send up to 1000 messages in one request; a batch counts as one request.`,
      },
      {
        slug: "webhooks",
        title: "Webhooks",
        content: `# Webhooks

## Events
Relay sends events such as message.delivered, message.bounced and message.opened to your endpoint as JSON POST requests.

## Verifying signatures
Each request has an X-Relay-Signature header: an HMAC SHA-256 of the raw request body, made with your webhook secret. Compute the same HMAC and compare it in constant time before trusting the event.

## Retries
If your endpoint does not answer with a 2xx status within 10 seconds, Relay retries with backoff for up to 24 hours.`,
      },
    ],
    evals: [
      { question: "How do I authenticate API requests?", mustInclude: ["Authorization"] },
      { question: "What happens when I exceed the rate limit?", mustInclude: ["429"] },
      { question: "Which header carries the webhook signature?", mustInclude: ["X-Relay-Signature"] },
    ],
  },
  {
    template: "it-helpdesk",
    brand: "Orbit Labs Intranet",
    kind: "Internal IT helpdesk",
    nav: ["Home", "People", "IT", "Facilities"],
    headline: "IT help for Orbit Labs staff",
    lead: "Accounts, devices, software and remote access.",
    accent: "#0369a1",
    docs: [
      {
        slug: "passwords",
        title: "Passwords and accounts",
        content: `# Passwords and accounts

## Reset your password
Go to id.orbitlabs.example and choose "Reset password". You need your phone with the authenticator app.

## Password rules
Passwords need at least 14 characters and are never shared by IT staff or requested by email.

## Lockout
After 5 wrong attempts the account is locked for 15 minutes.`,
      },
      {
        slug: "vpn",
        title: "VPN and remote access",
        content: `# VPN and remote access

## Connecting
Install the GlobalConnect app from the Software Center, sign in with your work account and approve the request in the authenticator app.

## When it does not connect
Check your internet connection, restart GlobalConnect and make sure the clock of your laptop is correct. If it still fails, open a ticket at help.orbitlabs.example.`,
      },
      {
        slug: "software-devices",
        title: "Software and devices",
        content: `# Software and devices

## Installing software
Approved software is available in the Software Center. For anything else, request it at help.orbitlabs.example under Requests > Software; approval takes up to 3 working days.

## New or broken laptop
Report broken hardware at help.orbitlabs.example. Replacement laptops are usually ready in 2 working days.`,
      },
    ],
    evals: [
      { question: "How do I reset my password?", mustInclude: ["id.orbitlabs.example"] },
      { question: "Which app do I use for the VPN?", mustInclude: ["GlobalConnect"] },
      { question: "How long is the account locked after wrong passwords?", mustInclude: ["15"] },
    ],
  },
  {
    template: "hr-policies",
    brand: "Brightfield People",
    kind: "HR portal",
    nav: ["Policies", "Benefits", "Payroll", "Contacts"],
    headline: "Everything about working at Brightfield",
    lead: "Leave, expenses, remote work and benefits in one place.",
    accent: "#b45309",
    docs: [
      {
        slug: "leave",
        title: "Annual leave",
        content: `# Annual leave

## Entitlement
Full-time employees have 25 days of paid leave per calendar year. Part-time employees have the same entitlement pro rata.

## Requesting leave
Request leave in the HR portal at least 2 weeks in advance. Your manager approves it.

## Carry-over
Up to 5 unused days can be carried over to the next year and must be used by 31 March.`,
      },
      {
        slug: "expenses",
        title: "Expenses",
        content: `# Expenses

## Submitting expenses
Submit expenses in the HR portal within 30 days, with a photo of each receipt.

## Travel
Book train travel in second class and flights in economy. Hotels up to 150 euro per night are approved automatically.

## Reimbursement
Approved expenses are paid with the next salary.`,
      },
      {
        slug: "remote-work",
        title: "Remote work",
        content: `# Remote work

## How much
Employees can work remotely up to 3 days per week, agreed with their manager.

## Equipment
Each employee can claim a one-time home office allowance of 300 euro.

## Working abroad
Working from another country needs HR approval in advance and is limited to 20 days per year.`,
      },
    ],
    evals: [
      { question: "How many days of annual leave do full-time employees have?", mustInclude: ["25"] },
      { question: "How many days a week can I work remotely?", mustInclude: ["3"] },
      { question: "What is the deadline to submit expenses?", mustInclude: ["30"] },
    ],
  },
  {
    template: "public-services",
    brand: "City of Riverton",
    kind: "Public services",
    nav: ["Services", "Waste", "Parking", "Contact"],
    headline: "Services for residents",
    lead: "Find services, requirements and opening hours.",
    accent: "#15803d",
    docs: [
      {
        slug: "id-cards",
        title: "Identity cards",
        content: `# Identity cards

## Renewing your identity card
Book an appointment online at the Citizen Service Office. Bring your old card and one recent passport photo. The fee is 22 euro.

## When it is ready
The new card is posted to your home address within 10 working days.`,
      },
      {
        slug: "waste",
        title: "Waste collection",
        content: `# Waste collection

## Schedule
Paper is collected on Mondays, plastic and metal on Wednesdays, and general waste on Fridays. Put the bins out before 7 am.

## Bulky items
Book a free pickup of bulky items (furniture, appliances) online, up to 4 items per month.`,
      },
      {
        slug: "parking",
        title: "Resident parking permits",
        content: `# Resident parking permits

## Who can apply
Residents with a car registered at an address in a paid parking zone.

## How to apply
Apply online with your car registration. The permit costs 60 euro per year and is valid from the day of payment.`,
      },
    ],
    evals: [
      { question: "What do I need to renew my identity card?", mustInclude: ["photo"] },
      { question: "When is paper collected?", mustInclude: ["Monday"] },
      { question: "How much is a resident parking permit?", mustInclude: ["60"] },
    ],
  },
  {
    template: "education",
    brand: "Westlake College",
    kind: "Student services",
    nav: ["Study", "Admissions", "Campus", "Library"],
    headline: "Study at Westlake",
    lead: "Information for students and applicants.",
    accent: "#be123c",
    docs: [
      {
        slug: "enrollment",
        title: "Enrollment and fees",
        content: `# Enrollment and fees

## Deadlines
Enrollment for the autumn semester is open from 1 July to 15 September. Late enrollment until 30 September costs an extra 50 euro.

## Fees
The tuition fee is 1,200 euro per year, payable in two instalments.`,
      },
      {
        slug: "exams",
        title: "Exams",
        content: `# Exams

## Registering
Register for each exam in the student portal at least 14 days before the exam date.

## Retakes
Each exam can be taken up to 3 times. Withdrawing at least 3 days before the exam does not count as an attempt.`,
      },
      {
        slug: "library",
        title: "Library",
        content: `# Library

## Opening hours
The library is open Monday to Friday from 8 am to 10 pm and on Saturdays from 9 am to 6 pm.

## Borrowing
Students can borrow up to 10 books for 3 weeks and renew them twice online.`,
      },
    ],
    evals: [
      { question: "When does enrollment for the autumn semester close?", mustInclude: ["15 September"] },
      { question: "How many times can I take an exam?", mustInclude: ["3"] },
      { question: "How long can I borrow a library book?", mustInclude: ["3 weeks"] },
    ],
  },
];
