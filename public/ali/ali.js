
      (function () {
        "use strict";
        var PRICE = 10, SHIPPING = 15;
        var AR = "٠١٢٣٤٥٦٧٨٩";
        function ar(n) { return String(n).replace(/[0-9]/g, function (d) { return AR[+d]; }); }
        function sar(n) { return ar(n) + " ر.س"; }
        function $(id) { return document.getElementById(id); }

        var state = {
          qty: { mint: 1, peach: 1 },
          stock: { mint: 120, peach: 94 },
          orders: [
            { id: 1042, name: "سارة العتيبي", paid: true, shipped: true, total: 45, method: "Apple Pay" },
            { id: 1041, name: "عبدالله الغامدي", paid: false, shipped: false, total: 45, method: null },
            { id: 1040, name: "نورة القحطاني", paid: true, shipped: false, total: 45, method: "مدى" }
          ],
          nextId: 1043,
          otpSent: false, otpVerified: false, resendTimer: null
        };

        var toastEl = $("toast"), toastTimer = null;
        function toast(msg) {
          toastEl.textContent = msg;
          toastEl.classList.add("show");
          clearTimeout(toastTimer);
          toastTimer = setTimeout(function () { toastEl.classList.remove("show"); }, 3200);
        }

        /* ---------- store / admin switch ---------- */
        function showView(admin) {
          $("storeView").classList.toggle("hidden", admin);
          $("adminView").classList.toggle("hidden", !admin);
          $("tabStore").classList.toggle("active", !admin);
          $("tabAdmin").classList.toggle("active", admin);
          if (admin) { $("adminDot").classList.remove("on"); renderAdmin(); }
          window.scrollTo({ top: 0 });
        }
        $("tabStore").addEventListener("click", function () { showView(false); });
        $("tabAdmin").addEventListener("click", function () { showView(true); });
        $("ctaOrder").addEventListener("click", function () {
          $("orderSection").scrollIntoView({ behavior: "smooth" });
        });

        /* ---------- quantities & totals ---------- */
        function totals() {
          var items = state.qty.mint + state.qty.peach;
          var products = items * PRICE;
          return { items: items, products: products, total: items > 0 ? products + SHIPPING : 0 };
        }
        function renderStore() {
          ["mint", "peach"].forEach(function (f) {
            var out = f === "mint" ? $("qtyMint") : $("qtyPeach");
            out.textContent = ar(state.qty[f]);
            var note = f === "mint" ? $("stockMint") : $("stockPeach");
            note.innerHTML = "متوفر: <span class='num'>" + ar(state.stock[f]) + "</span> عبوة";
            note.classList.toggle("low", state.stock[f] <= 10);
            (f === "mint" ? $("cardMint") : $("cardPeach")).classList.toggle("out", state.stock[f] === 0);
          });
          document.querySelectorAll("[data-step]").forEach(function (b) {
            var p = b.getAttribute("data-step").split(",");
            var f = p[0], d = +p[1];
            b.disabled = d < 0 ? state.qty[f] <= 0 : state.qty[f] >= state.stock[f];
          });
          var t = totals();
          $("sumItems").textContent = ar(t.items);
          $("sumProducts").textContent = sar(t.products);
          $("sumTotal").textContent = sar(t.total);
          $("payBtnTotal").textContent = sar(t.total);
          $("payBtn").disabled = t.items === 0;
        }
        document.querySelectorAll("[data-step]").forEach(function (b) {
          b.addEventListener("click", function () {
            var p = b.getAttribute("data-step").split(",");
            var f = p[0], d = +p[1];
            state.qty[f] = Math.min(state.stock[f], Math.max(0, state.qty[f] + d));
            renderStore();
          });
        });

        /* ---------- checkout validation ---------- */
        function setMsg(id, text, kind) {
          var m = $(id);
          m.textContent = text || "";
          m.className = "msg" + (kind ? " " + kind : "");
        }
        function phoneValid() { return /^05\d{8}$/.test($("phone").value.trim()); }

        $("phone").addEventListener("input", function () {
          if (state.otpVerified) {
            state.otpVerified = false;
            setMsg("phoneMsg", "تغيّر الرقم — أعد إرسال رمز التحقق.", "err");
          }
        });

        $("sendOtp").addEventListener("click", function () {
          if (!phoneValid()) {
            $("phone").classList.add("err");
            setMsg("phoneMsg", "اكتب رقم جوال سعودي صحيح يبدأ بـ 05 ويتكون من ١٠ أرقام.", "err");
            return;
          }
          $("phone").classList.remove("err");
          state.otpSent = true;
          $("otpRow").classList.add("show");
          setMsg("phoneMsg", "تم إرسال رمز التحقق إلى جوالك.", "ok");
          var btn = $("sendOtp"), left = 60;
          btn.disabled = true;
          btn.textContent = "إعادة الإرسال (" + ar(left) + ")";
          clearInterval(state.resendTimer);
          state.resendTimer = setInterval(function () {
            left--;
            if (left <= 0) {
              clearInterval(state.resendTimer);
              btn.disabled = false;
              btn.textContent = "إعادة إرسال الرمز";
            } else {
              btn.textContent = "إعادة الإرسال (" + ar(left) + ")";
            }
          }, 1000);
          $("otp").focus();
        });

        $("verifyOtp").addEventListener("click", function () {
          var code = $("otp").value.trim();
          if (!/^\d{4}$/.test(code)) {
            $("otp").classList.add("err");
            setMsg("phoneMsg", "اكتب رمز التحقق المكوّن من ٤ أرقام.", "err");
            return;
          }
          $("otp").classList.remove("err");
          state.otpVerified = true;
          setMsg("phoneMsg", "✓ تم التحقق من رقم الجوال.", "ok");
          $("otpRow").classList.remove("show");
        });

        function validateCheckout() {
          var ok = true;
          if (!phoneValid()) {
            $("phone").classList.add("err");
            setMsg("phoneMsg", "اكتب رقم جوال سعودي صحيح يبدأ بـ 05 ويتكون من ١٠ أرقام.", "err");
            ok = false;
          } else if (!state.otpVerified) {
            setMsg("phoneMsg", "تحقق من رقم جوالك أولاً — اضغط «إرسال الرمز» واكتب الرمز اللي يوصلك.", "err");
            ok = false;
          } else {
            $("phone").classList.remove("err");
          }
          var name = $("fullName").value.trim();
          if (name.length < 3) {
            $("fullName").classList.add("err");
            setMsg("nameMsg", "اكتب الاسم الكامل.", "err");
            ok = false;
          } else {
            $("fullName").classList.remove("err");
            setMsg("nameMsg", "", "");
          }
          var addr = $("shortAddr").value.trim().toUpperCase();
          if (!/^[A-Z]{4}\d{4}$/.test(addr)) {
            $("shortAddr").classList.add("err");
            setMsg("addrMsg", "العنوان المختصر: ٤ أحرف إنجليزية + ٤ أرقام، مثل RYDJ1234.", "err");
            ok = false;
          } else {
            $("shortAddr").classList.remove("err");
            setMsg("addrMsg", "", "");
          }
          if (totals().items === 0) { toast("اختر عبوة وحدة على الأقل قبل الدفع."); ok = false; }
          return ok;
        }

        /* ---------- payment sheet ---------- */
        var overlay = $("overlay"), sheet = $("sheet");
        function closeSheet() { overlay.classList.remove("open"); sheet.innerHTML = ""; }
        overlay.addEventListener("click", function (e) { if (e.target === overlay) closeSheet(); });
        document.addEventListener("keydown", function (e) { if (e.key === "Escape") closeSheet(); });

        function openSheet() {
          var t = totals();
          var itemsLine = [];
          if (state.qty.mint) itemsLine.push("نعناع × " + ar(state.qty.mint));
          if (state.qty.peach) itemsLine.push("خوخ × " + ar(state.qty.peach));
          sheet.innerHTML =
            '<button type="button" class="close-x" id="sheetClose" aria-label="إغلاق">✕</button>' +
            '<h3 id="sheetTitle">إتمام الدفع</h3>' +
            '<p class="sub">طلبك: ' + itemsLine.join(" · ") + ' — الإجمالي <b>' + sar(t.total) + '</b> شامل الشحن</p>' +
            '<button type="button" class="method" id="mApple"><span>Apple Pay<small>ادفع بلمسة وحدة من جهازك</small></span><span>Apple Pay</span></button>' +
            '<button type="button" class="method" id="mMada"><span>مدى / بطاقة<small>ادفع برقم البطاقة</small></span><span>mada مدى</span></button>' +
            '<div class="card-form" id="cardForm">' +
              '<div class="field"><label for="ccNum">رقم البطاقة</label><input id="ccNum" inputmode="numeric" placeholder="0000 0000 0000 0000" maxlength="19" /></div>' +
              '<div class="field"><label for="ccName">الاسم على البطاقة</label><input id="ccName" placeholder="الاسم الكامل" style="direction:rtl;text-align:right" /></div>' +
              '<div class="two">' +
                '<div class="field"><label for="ccExp">تاريخ الانتهاء</label><input id="ccExp" inputmode="numeric" placeholder="MM/YY" maxlength="5" /></div>' +
                '<div class="field"><label for="ccCvc">CVV</label><input id="ccCvc" inputmode="numeric" placeholder="123" maxlength="3" /></div>' +
              '</div>' +
              '<p class="msg" id="ccMsg"></p>' +
              '<button type="button" class="pay-btn" id="ccPay">ادفع ' + sar(t.total) + '</button>' +
            '</div>';
          overlay.classList.add("open");
          $("sheetClose").addEventListener("click", closeSheet);
          $("mApple").addEventListener("click", function () { processPayment("Apple Pay"); });
          $("mMada").addEventListener("click", function () {
            $("cardForm").classList.add("show");
            $("ccNum").focus();
          });
          $("ccNum").addEventListener("input", function () {
            var v = this.value.replace(/\D/g, "").slice(0, 16);
            this.value = v.replace(/(.{4})/g, "$1 ").trim();
          });
          $("ccExp").addEventListener("input", function () {
            var v = this.value.replace(/\D/g, "").slice(0, 4);
            this.value = v.length > 2 ? v.slice(0, 2) + "/" + v.slice(2) : v;
          });
          $("ccCvc").addEventListener("input", function () {
            this.value = this.value.replace(/\D/g, "").slice(0, 3);
          });
          $("ccPay").addEventListener("click", function () {
            var num = $("ccNum").value.replace(/\s/g, "");
            var bad = "";
            if (!/^\d{16}$/.test(num)) bad = "اكتب رقم بطاقة صحيح من ١٦ رقم.";
            else if ($("ccName").value.trim().length < 3) bad = "اكتب الاسم على البطاقة.";
            else if (!/^(0[1-9]|1[0-2])\/\d{2}$/.test($("ccExp").value)) bad = "اكتب تاريخ الانتهاء بصيغة MM/YY.";
            else if (!/^\d{3}$/.test($("ccCvc").value)) bad = "اكتب رمز CVV من ٣ أرقام.";
            if (bad) {
              var m = $("ccMsg"); m.textContent = bad; m.className = "msg err";
              return;
            }
            processPayment("مدى");
          });
        }

        function processPayment(method) {
          sheet.innerHTML =
            '<div class="center"><div class="spinner" role="status" aria-label="جارٍ تنفيذ الدفع"></div>' +
            '<h3>جارٍ تنفيذ الدفع…</h3><p class="sub">لحظات ويتأكد طلبك</p></div>';
          setTimeout(function () { completeOrder(method); }, 1300);
        }

        function completeOrder(method) {
          var t = totals();
          var order = {
            id: state.nextId++, name: $("fullName").value.trim(),
            paid: true, shipped: false, total: t.total, method: method
          };
          state.orders.unshift(order);
          state.stock.mint -= state.qty.mint;
          state.stock.peach -= state.qty.peach;
          state.qty = { mint: 0, peach: 0 };
          $("adminDot").classList.add("on");
          sheet.innerHTML =
            '<div class="center">' +
            '<div class="success-ic">✓</div>' +
            '<h3>تم استلام طلبك، شكراً لك!</h3>' +
            '<p class="sub">رقم طلبك <b>#' + ar(order.id) + '</b> — بيوصلك خلال ٢–٣ أيام عمل على عنوانك الوطني المختصر.<br />إجمالي ما دفعته: <b>' + sar(order.total) + '</b> عبر ' + method + '</p>' +
            '<button type="button" class="pay-btn" id="doneBtn">تمام</button>' +
            '</div>';
          $("doneBtn").addEventListener("click", function () {
            closeSheet();
            $("checkoutForm").reset();
            state.otpSent = false; state.otpVerified = false;
            $("otpRow").classList.remove("show");
            setMsg("phoneMsg", "", "");
            renderStore();
            window.scrollTo({ top: 0, behavior: "smooth" });
          });
          renderStore();
        }

        $("checkoutForm").addEventListener("submit", function (e) {
          e.preventDefault();
          if (validateCheckout()) openSheet();
          else {
            var firstErr = document.querySelector(".form-card input.err");
            if (firstErr) firstErr.scrollIntoView({ behavior: "smooth", block: "center" });
          }
        });

        /* ---------- admin ---------- */
        function pillPaid(o) { return o.paid ? '<span class="pill paid">✓ مدفوع</span>' : '<span class="pill pending">◷ بانتظار الدفع</span>'; }
        function pillShip(o) { return o.shipped ? '<span class="pill shipped">▣ تم الشحن</span>' : '<span class="pill new">▢ جديد</span>'; }

        function renderAdmin() {
          var body = $("ordersBody");
          body.innerHTML = state.orders.map(function (o) {
            return "<tr>" +
              '<td data-l="الطلب"><b>#' + ar(o.id) + "</b></td>" +
              '<td data-l="العميل">' + o.name + "</td>" +
              '<td data-l="الدفع">' + pillPaid(o) + "</td>" +
              '<td data-l="الشحن">' + pillShip(o) + "</td>" +
              '<td data-l="الإجمالي"><b>' + sar(o.total) + "</b></td>" +
              "</tr>";
          }).join("");
          var paidSum = state.orders.reduce(function (s, o) { return s + (o.paid ? o.total : 0); }, 0);
          $("statOrders").textContent = ar(state.orders.length);
          $("statPaid").textContent = sar(paidSum);
          $("statStock").textContent = ar(state.stock.mint + state.stock.peach);
          $("invMint").textContent = ar(state.stock.mint);
          $("invPeach").textContent = ar(state.stock.peach);
          var paid = state.orders.filter(function (o) { return o.paid; });
          $("paymentsList").innerHTML = paid.length ? paid.map(function (o) {
            return '<div class="pay-row"><div class="who"><b>' + o.name + '</b><span>طلب #' + ar(o.id) + ' — ' + (o.method || "بطاقة") + '</span></div>' +
              '<span class="pill paid">✓ مدفوع</span><b>' + sar(o.total) + "</b></div>";
          }).join("") : '<p class="empty-note">لا توجد مدفوعات مستلمة بعد.</p>';
          renderStore();
        }

        document.querySelectorAll("[data-atab]").forEach(function (b) {
          b.addEventListener("click", function () {
            document.querySelectorAll("[data-atab]").forEach(function (x) { x.classList.toggle("active", x === b); });
            ["orders", "stock", "payments"].forEach(function (k) {
              $("apanel-" + k).classList.toggle("hidden", k !== b.getAttribute("data-atab"));
            });
          });
        });

        document.querySelectorAll("[data-inv]").forEach(function (b) {
          b.addEventListener("click", function () {
            var p = b.getAttribute("data-inv").split(",");
            var f = p[0], d = +p[1];
            state.stock[f] = Math.max(0, state.stock[f] + d);
            if (state.qty[f] > state.stock[f]) state.qty[f] = state.stock[f];
            renderAdmin();
          });
        });
        document.querySelectorAll("[data-edit]").forEach(function (b) {
          b.addEventListener("click", function () {
            var f = b.getAttribute("data-edit");
            var box = $("edit-" + f);
            box.classList.toggle("show");
            if (box.classList.contains("show")) {
              $("input-" + f).value = state.stock[f];
              $("input-" + f).focus();
            }
          });
        });
        document.querySelectorAll("[data-save]").forEach(function (b) {
          b.addEventListener("click", function () {
            var f = b.getAttribute("data-save");
            var v = parseInt($("input-" + f).value, 10);
            if (isNaN(v) || v < 0) { toast("اكتب كمية صحيحة (صفر أو أكثر)."); return; }
            state.stock[f] = v;
            if (state.qty[f] > v) state.qty[f] = v;
            $("edit-" + f).classList.remove("show");
            renderAdmin();
            toast("تم تحديث مخزون " + (f === "mint" ? "النعناع" : "الخوخ") + " إلى " + ar(v) + " عبوة.");
          });
        });

        renderStore();
      })();
    