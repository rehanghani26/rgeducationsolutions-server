# RGES Server

## School fees

In the school portal, open **Settings → Payment Configuration → Global Policies**. Enter the school's transfer instructions or counter hours and choose whether to accept partial payments.

Students open **Fees → Report Payment** after paying the school. A student can submit one pending request per academic session. A transfer requires a reference. Finance staff with collection permission check the bank statement or cash register in **Fees → Payment Requests**. Confirmation issues a receipt and updates the balance and cashbook together. Declining requires a reason. A student can then correct the payment details and resubmit.

For direct counter collections, use the student's ledger. Resolve a pending report first to avoid issuing a second receipt. Cheques require clearance. Historical receipts remain available. Reconcile any outstanding legacy gateway orders before retiring the old fee checkout.

## Prepaid portal subscriptions

School accounts use prepaid terms with manual renewal. Super admins are exempt. Platform operators manage billing separately from school fees and the school's trial, standard or enterprise plan.

1. Deploy the server and both frontends against the same API. Configure the admin site to serve its application at `/subscription-checkout` on direct navigation. This guest route does not require an admin login.
2. Configure the server variables shown in `.env.example`. Set `ADMIN_UI_URL` to the admin site's origin. Keep Cashfree credentials on the server. Start with sandbox credentials and `PAYMENT_GATEWAY_MODE=sandbox`.
3. Allowlist the admin site domain with Cashfree and configure payment events at `https://<api-host>/api/v1/subscriptions/webhook/cashfree`. Preserve the raw JSON body and signature headers at the proxy. See [Cashfree hosted checkout](https://www.cashfree.com/docs/payments/online/web/redirect).
4. In **RGES Admin → Schools → Subscriptions**, set the user and student prices in INR, the term length and the renewal reminder window in days. Enable the requirement for a test school. Verify an unpaid login, checkout, payment confirmation and access before rolling out to other schools.
5. For live payments, use the production credentials, `PAYMENT_GATEWAY_MODE=production` and an HTTPS admin origin. Sandbox purchases never grant production access. Disable the test school's billing before changing environments if its users should retain access during rollout.

The **Subscriptions** sidebar shows all schools. Paid includes nearly expired accounts. Remaining includes unpaid and expired accounts. Open a school for individual order history. Early renewal extends the existing expiry. A checkout keeps the price and duration reserved when it was opened.

Access is granted after the server verifies the order, amount, currency and successful payment. If confirmation is delayed, use **Check payment** before paying again. Disabling a school's subscription requirement restores access without changing expiry dates. School holds and disabled accounts still apply.
