import Link from "next/link";
import { Brand } from "@/app/brand";
import { COMPANY } from "@/lib/company";

export const metadata = {
  title: "Legal — TMDMap",
  description: `${COMPANY.service} is operated by ${COMPANY.name}.`,
};

/**
 * Required trading disclosures plus the terms of use.
 *
 * The point of this page is that the service has a named operator. Without it
 * the only party behind the site is whoever registered the domain, personally.
 */
export default function Legal() {
  return (
    <main
      style={{
        maxWidth: 720,
        margin: "0 auto",
        padding: "48px 24px 96px",
        lineHeight: 1.6,
      }}
    >
      <Brand />

      <h1 style={{ marginTop: 32 }}>Legal</h1>

      <h2>Who operates this service</h2>
      <p>
        {COMPANY.service} is operated by <strong>{COMPANY.name}</strong>, a
        private limited company registered in {COMPANY.jurisdiction} under
        company number <strong>{COMPANY.number}</strong>.
      </p>
      <p>
        Registered office: {COMPANY.registeredOffice}
        <br />
        Contact: {COMPANY.contact}
      </p>
      <p>
        All agreements relating to {COMPANY.service} — including access,
        subscriptions, and use of mapping data — are entered into with{" "}
        {COMPANY.name} and not with any individual director, employee, or
        contractor.
      </p>

      <h2>Mapping data</h2>
      <p>
        Mapping shown in {COMPANY.service} contains Ordnance Survey data ©
        Crown copyright and database right. It is made available under the
        licence held by {COMPANY.name} with Ordnance Survey. Your right to use
        it is limited to the terms of that licence and to the permissions set
        out in your own agreement with {COMPANY.name}.
      </p>
      <p>
        You may not resell, redistribute, sublicense, or publish the mapping, or
        extract it for use in any other product or service, except as expressly
        permitted in writing.
      </p>

      <h2>Accounts</h2>
      <p>
        Accounts are issued to a single named user. Credentials must not be
        shared. Access is logged, and accounts found in use by more than one
        person may be suspended without refund.
      </p>

      <h2>Governing law</h2>
      <p>
        These terms are governed by the laws of {COMPANY.jurisdiction}, and the
        courts of {COMPANY.jurisdiction} have exclusive jurisdiction.
      </p>

      <p style={{ marginTop: 40 }}>
        <Link href="/login">Back to sign in</Link>
      </p>
    </main>
  );
}
