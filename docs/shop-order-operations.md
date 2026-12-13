# Shop order operations

Shop admin lists the order's payment state, preparation state, carrier delivery state, tracking reference and original label together. The carrier label can arrive later without a status change; synchronization updates the saved label in both the order and shipment records.

Filters run server-side over immutable order snapshots: product name/SKU, total charged to the customer (inclusive min/max SAR with at most two decimal places), order state, payment state, label availability and order/customer/phone/tracking search. Name matches use literal substrings; product edits do not rewrite historical order names. Lists have 20 orders per page.

Select the current page's orders (maximum 20) for preparation, ready, hold, return to pending preparation, provider synchronization or label issuance. Changing filters/pages clears selection. The browser submits each selected order sequentially and shows individual successes/failures. Stopping a batch stops before the next order; it cannot undo an in-flight operation. After disconnecting, refresh states before retrying.

Preparation is independent of provider state. Preparing/ready requires a recorded paid state; readiness does not spend funds or issue a label. Holding disables automatic issuance. Payment confirmation and delivery are never assigned manually. Edits use the order lock plus a version check and write order events. Issuance rechecks payment, hold, cancellation and shipping-cost/wallet guards through the existing lifecycle. Repeating issuance on an issued order returns its existing shipment. An unknown provider result stays under review and is not blindly retried.

Printing downloads a single PDF containing the already-issued labels in the selected order, preserving original page sizes. It does not issue shipments or mark them delivered. The complete selection is required; missing/failed labels cause an error naming the affected order and no partial file. Limits: 20 orders, 10 pages per input label, 100 total pages and 25 MiB total input. The existing HTTPS/DNS/redirect/size checks handle downloads; metadata is never accepted as a fetch URL from the client. An export event means a PDF was prepared, not proof a physical printer succeeded. The browser downloads the PDF for the administrator to open and print.

PDFs are combined using the pinned pdf-lib dependency: https://pdf-lib.js.org/docs/api/classes/pdfdocument#copypages . Source annotations and page actions are omitted from the print copy; labels are not scaled or rasterized. All new routes are under existing admin authentication/origin checks.

Validation: mocked payments, OTP and labels in isolated fixtures; exact-amount filters, status/version guards, partial batches, held/unpaid orders, repeated issuance, late labels, complete PDF output and authorization. No production purchase, shipment issuance, cancellation or refund is performed as part of deployment tests.
