/**
 * The operating entity.
 *
 * Every outward-facing use of the service — the terms, the data licence, the
 * OS Data Hub account, the billing relationship — is the company's, not any
 * individual's. Kept in one place so nothing drifts back into a personal name.
 *
 * The Companies (Trading Disclosures) Regulations 2008 require the registered
 * name, number, and registered office to appear on the website, so these are
 * published rather than optional.
 */
export const COMPANY = {
  name: "TM Design Services Ltd",
  number: "17417666",
  registeredOffice:
    "Barn Studio, Wetreins Lane, Farndon, Chester, CH3 6NY, United Kingdom",
  jurisdiction: "England and Wales",
  contact: "info@tmdesignservices.com",
  service: "TMDMap",
} as const;

/** One-line form for footers and burned-in captions. */
export const COMPANY_LINE = `${COMPANY.service} is a service of ${COMPANY.name} (registered in ${COMPANY.jurisdiction}, no. ${COMPANY.number}).`;
