/**
 * Author-written wording for the decoy-storm fixture. Seed A tunes s_fold; seed B is a second wording set by the same
 * author (a robustness check, not an independent hold-out). Persona: the customer-support desk of "Ledgerline", a SaaS
 * invoicing vendor; the storm is an SSO outage after a release (error AUTH-502).
 */
export interface Wording {
  stormSummaries: string[];
  stormDetails: string[];
  terseSummaries: string[];
  terseDetails: string[];
  /** Trap template: `{org}`, `{acct}`, `{person}`, `{code}`. */
  trapSummary: string;
  trapDetail: string;
  /** Storm members filed under Billing (truth = storm). The last one is terse. */
  misfiled: [string, string][];
  /** Genuinely different Billing / Invoices problems that share a few words with the storm. */
  otherService: [string, string][];
  /** How-to questions on Login & SSO. */
  howTo: [string, string][];
  /** Token-sharing decoys: carry AUTH-502 but ask for something else. */
  tokenSharing: [string, string][];
  /** Before the storm: 2 in phase 1 + the pre-onset blip. */
  beforeStorm: [string, string][];
  alreadyLinked: [string, string][];
  alreadyResolved: [string, string][];
  /** Normal-day traffic per service (5 services, cycled). */
  background: Record<'login' | 'billing' | 'invoices' | 'integrations' | 'general', [string, string][]>;
}

export const WORDING: Record<'A' | 'B', Wording> = {
  A: {
    stormSummaries: [
      'SSO login fails with AUTH-502',
      "Can't sign in - error AUTH-502 on the login page",
      'AUTH-502 after the Okta redirect',
      'Login page returns 502 since your release',
      'All our users are locked out, AUTH-502',
      'Single sign-on broken: 502 Bad Gateway',
      'unable to log in to ledgerline, auth-502 error',
      'Sign-in loop ends in AUTH-502',
      'Our team cannot authenticate - AUTH-502',
      'SAML login gives AUTH-502 (502)',
      'Ledgerline SSO down for us, AUTH-502',
      'Login broken since 14:00, AUTH-502 after redirect',
    ],
    stormDetails: [
      'Since about 2pm every user at our company gets error AUTH-502 after the Okta redirect.',
      'Our finance team is locked out. The login page shows AUTH-502 right after the identity provider step.',
      'Nobody can sign in with SSO today; the page says AUTH-502 and then 502 Bad Gateway.',
      'We get AUTH-502 on the login page. It started right after your 14:00 release.',
      'Entire staff blocked from logging in, error code AUTH-502 shown after the redirect to our identity provider.',
      'Login fails for all our users with a 502. Error AUTH-502. Please advise urgently.',
      'SSO sign-in has been failing for the whole office since the afternoon, AUTH-502 every time.',
    ],
    terseSummaries: ['cant login!!', 'help asap', 'login broken', 'locked out pls fix', '502 error login', 'cannot sign in'],
    terseDetails: ['help', 'urgent', '502', 'we are stuck', 'pls', 'any update?'],
    trapSummary: '{org}: whole team locked out ({code})',
    trapDetail: 'Account {acct}. {person} and 14 others at {org} cannot sign in. Every attempt ends in AUTH-502 after the SSO redirect.',
    misfiled: [
      ["Can't log in to download my invoice PDF, AUTH-502", 'The SSO login fails with AUTH-502 so I cannot reach billing to get the invoice.'],
      ['Billing portal login fails with AUTH-502', 'Trying to pay our invoice but the login gives AUTH-502 after the Okta redirect.'],
      ['help asap cant get in', 'urgent'],
    ],
    otherService: [
      ['Invoice PDF export times out since the 14:00 release', 'Exporting a 40-page invoice PDF spins and times out. Started after the release.'],
      ['SSO field missing on the invoice header', 'Our invoice template lost the SSO account id field we print in the header.'],
      ['Card declined when paying the annual plan', 'Our corporate card is declined on the payment page although the bank shows no block.'],
      ['Invoice totals wrong after the update', 'VAT is added twice on invoices created since the update this afternoon.'],
      ['Login name printed wrong on billing emails', 'The billing email shows our old login name instead of the company name.'],
    ],
    howTo: [
      ['How do I reset my password?', 'I forgot my password, where is the reset link?'],
      ['How do I add a new user to our SSO?', 'We hired someone, how can I add them to the SSO settings?'],
      ['Where do I find SAML metadata for our IdP?', 'Our admin needs the SAML metadata XML to configure the identity provider.'],
    ],
    tokenSharing: [
      [
        "Please send the RCA for last month's AUTH-502 outage",
        'Our compliance team needs the root cause analysis document for the AUTH-502 incident in October for our audit file.',
      ],
      [
        'Is the October AUTH-502 incident covered by an SLA credit?',
        'Finance asks whether we receive a service credit for the auth-502 downtime last month, and how to claim it.',
      ],
    ],
    beforeStorm: [
      ['SSO login failing for one user', 'Since this morning one of our users cannot sign in with SSO; everyone else is fine.'],
      ['Login error on sign in for a contractor', 'A contractor gets an error when signing in. AUTH-502 shown once.'],
      ['Okta redirect fails to log in', 'Redirect after Okta gave a 502 error page for me a moment ago.'],
    ],
    alreadyLinked: [
      ['SSO login failing with AUTH-502', 'Since 2pm everyone here gets AUTH-502 when signing in.'],
      ['Sign in broken after the release, 502', 'Login page shows 502 and AUTH-502 for all staff.'],
    ],
    alreadyResolved: [['Login broken AUTH-502 for everyone', 'Whole company locked out with AUTH-502 after the Okta redirect.']],
    background: {
      login: [
        ['Add our second email domain to SSO', 'We acquired a company and need their domain allowed for single sign-on.'],
        ['Session timeout too short', 'Users are logged out after 15 minutes of inactivity; can we extend it?'],
      ],
      billing: [
        ['Question about the annual plan', 'What is the discount on the annual plan?'],
        ['Update the credit card on file', 'How do I change the card we pay with?'],
        ['Change the company name on invoices', 'Our name changed after a rebrand.'],
      ],
      invoices: [
        ['Invoice template font wrong', 'The PDF invoice shows the wrong font in the header.'],
        ['Add VAT number to invoices', 'We need our VAT id printed on invoices.'],
        ['Invoice numbering gap', 'Invoice numbers skip from 104 to 106.'],
      ],
      integrations: [
        ['Slack integration not posting', 'Notifications to Slack stopped appearing.'],
        ['Zapier trigger delayed', 'The Zapier trigger fires ten minutes late.'],
        ['Webhook retries?', 'How many times do webhooks retry on failure?'],
      ],
      general: [
        ['Export customers to CSV', 'Is there a way to export our customer list?'],
        ['Dark mode request', 'Any plans for dark mode?'],
        ['API rate limit docs', 'Where are the API rate limits documented?'],
      ],
    },
  },
  B: {
    stormSummaries: [
      'Authentication outage: users bounced with AUTH-502',
      'Nobody at our firm can log on (502)',
      'Sign on down, gateway error AUTH-502',
      'Identity provider handoff ends in AUTH-502',
      'Cannot access Ledgerline, login returns Bad Gateway',
      'Entire org unable to sign in since this afternoon',
      'auth-502 blocking staff logins',
      'Log in attempts end in a 502 error',
      'SSO redirect dead - AUTH-502 shown',
      'Platform login unavailable, AUTH-502',
      'Everyone gets a gateway error at sign on',
      'AUTH-502 on every SSO attempt',
    ],
    stormDetails: [
      'After the afternoon release our whole department is bounced at login with AUTH-502.',
      'Staff try to sign in via SSO and see a 502 Bad Gateway, code AUTH-502; nobody gets through.',
      'Starting around 14:00 the sign-on page fails for every employee; AUTH-502 appears after the identity provider step.',
      'We are completely blocked from the app because login throws AUTH-502 for all accounts.',
      'Users report a gateway error, AUTH-502, immediately after authenticating with our IdP.',
      'Authentication has been failing for hours across our company with AUTH-502.',
      'No one in the team can get past the SSO screen, it shows AUTH-502.',
    ],
    terseSummaries: ['login down', 'cant get in!', 'sso dead', 'not working login', 'help login 502', 'blocked'],
    terseDetails: ['asap', '???', 'please', 'same as everyone', 'down', 'fix'],
    trapSummary: '{org} staff cannot log on ({code})',
    trapDetail: 'Customer account {acct}: {person} reports that all of {org} is blocked at sign on with AUTH-502 since the release.',
    misfiled: [
      ['Invoices unreachable, sign on fails with AUTH-502', 'I need to download invoices but SSO gives AUTH-502 at sign on.'],
      ['Billing page: AUTH-502 at login', 'Opening billing sends me to SSO which ends in AUTH-502.'],
      ['cant get in help asap', 'pls'],
    ],
    otherService: [
      ['PDF export of invoices slow since the afternoon release', 'Large invoice exports take minutes and then fail.'],
      ['Invoice header lost our SSO tenant id', 'The tenant id we print on invoices is missing in the header.'],
      ['Payment rejected for the yearly plan', 'Our card was rejected while renewing the yearly subscription.'],
      ['Tax doubled on new invoices since the update', 'Invoices created after the update show the tax line twice.'],
      ['Wrong sign on name on billing notices', 'Billing notices are addressed to an old sign on name.'],
    ],
    howTo: [
      ['How can I recover my password?', 'Looking for the steps to recover a lost password.'],
      ['How to invite a colleague to SSO?', 'Where do I add another person to our single sign-on setup?'],
      ['Do you have SAML metadata for the IdP?', 'Need the metadata file to finish the identity provider setup.'],
    ],
    tokenSharing: [
      [
        'Requesting the incident report for the AUTH-502 outage in October',
        'Our auditors ask for the written post-incident report about last month\'s AUTH-502 event.',
      ],
      [
        'Service credit for the AUTH-502 downtime last month?',
        'Do we qualify for the SLA credit for October\'s auth-502 downtime, and where do we apply?',
      ],
    ],
    beforeStorm: [
      ['One user cannot log on with SSO', 'Just one person on our team fails SSO since yesterday.'],
      ['Sign in fails 502 for a new hire', 'Our new hire sees AUTH-502 when logging in the first time.'],
      ['Okta handoff gives a 502 error', 'Got a 502 page after the Okta step a moment ago.'],
    ],
    alreadyLinked: [
      ['Everyone gets AUTH-502 when logging in', 'Our staff all see AUTH-502 at login since the release.'],
      ['Login failing, gateway 502 after deploy', 'Sign on page shows 502 for the whole org.'],
    ],
    alreadyResolved: [['Entire company AUTH-502 at sign in', 'All staff locked out, AUTH-502 after the IdP redirect.']],
    background: {
      login: [
        ['Allow a second domain for single sign-on', 'Please add our subsidiary domain to the SSO allow list.'],
        ['Users logged out too often', 'Can the idle session limit be raised from 15 minutes?'],
      ],
      billing: [
        ['Nonprofit pricing?', 'Do you offer nonprofit pricing?'],
        ['Change the billing contact email', 'Where do I change the billing contact?'],
        ['Duplicate invoice emailed', 'We got the same invoice twice.'],
      ],
      invoices: [
        ['Invoice logo misaligned', 'The logo is cut off on the PDF.'],
        ['Add a PO number to the invoice', 'We need a purchase order number field.'],
        ['Currency rounding on invoices', 'Totals round differently in EUR.'],
      ],
      integrations: [
        ['Teams integration silent', 'No messages arrive in Microsoft Teams.'],
        ['Make scenario runs late', 'Our Make scenario runs late.'],
        ['Webhook signature docs', 'How do I verify webhook signatures?'],
      ],
      general: [
        ['Bulk import clients', 'Can we import clients from a spreadsheet?'],
        ['Mobile app wish', 'Please add a mobile app.'],
        ['Which SDK versions are supported?', 'We use the Node SDK and want to know the support policy.'],
      ],
    },
  },
};
