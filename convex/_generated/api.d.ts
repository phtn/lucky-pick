/* eslint-disable */
/**
 * Generated `api` utility.
 *
 * THIS CODE IS AUTOMATICALLY GENERATED.
 *
 * To regenerate, run `npx convex dev`.
 * @module
 */

import type * as accounts_contacts from "../accounts/contacts.js";
import type * as accounts_d from "../accounts/d.js";
import type * as accounts_helpers from "../accounts/helpers.js";
import type * as accounts_m from "../accounts/m.js";
import type * as accounts_q from "../accounts/q.js";
import type * as credits_d from "../credits/d.js";
import type * as credits_helpers from "../credits/helpers.js";
import type * as crons from "../crons.js";
import type * as csvBaseline from "../csvBaseline.js";
import type * as games_d from "../games/d.js";
import type * as games_helpers from "../games/helpers.js";
import type * as games_m from "../games/m.js";
import type * as games_q from "../games/q.js";
import type * as ledger_audit from "../ledger/audit.js";
import type * as ledger_d from "../ledger/d.js";
import type * as ledger_m from "../ledger/m.js";
import type * as ledger_post from "../ledger/post.js";
import type * as ledger_q from "../ledger/q.js";
import type * as ledger_wallets from "../ledger/wallets.js";
import type * as lib_auth from "../lib/auth.js";
import type * as lib_testIdentities from "../lib/testIdentities.js";
import type * as migrations_creditsToWallets from "../migrations/creditsToWallets.js";
import type * as money_cashoutData from "../money/cashoutData.js";
import type * as money_cashouts from "../money/cashouts.js";
import type * as money_d from "../money/d.js";
import type * as money_topups from "../money/topups.js";
import type * as notifications_d from "../notifications/d.js";
import type * as notifications_helpers from "../notifications/helpers.js";
import type * as notifications_m from "../notifications/m.js";
import type * as notifications_q from "../notifications/q.js";
import type * as pcsoSync from "../pcsoSync.js";
import type * as plays_d from "../plays/d.js";
import type * as plays_m from "../plays/m.js";
import type * as plays_q from "../plays/q.js";
import type * as resultValidators from "../resultValidators.js";
import type * as resultsImport from "../resultsImport.js";
import type * as tickets_d from "../tickets/d.js";
import type * as tickets_m from "../tickets/m.js";
import type * as tickets_overview from "../tickets/overview.js";
import type * as tickets_q from "../tickets/q.js";
import type * as tickets_results from "../tickets/results.js";
import type * as tickets_sales from "../tickets/sales.js";
import type * as tickets_settle from "../tickets/settle.js";
import type * as users_m from "../users/m.js";
import type * as users_q from "../users/q.js";
import type * as users_v from "../users/v.js";
import type * as utils from "../utils.js";

import type {
  ApiFromModules,
  FilterApi,
  FunctionReference,
} from "convex/server";

declare const fullApi: ApiFromModules<{
  "accounts/contacts": typeof accounts_contacts;
  "accounts/d": typeof accounts_d;
  "accounts/helpers": typeof accounts_helpers;
  "accounts/m": typeof accounts_m;
  "accounts/q": typeof accounts_q;
  "credits/d": typeof credits_d;
  "credits/helpers": typeof credits_helpers;
  crons: typeof crons;
  csvBaseline: typeof csvBaseline;
  "games/d": typeof games_d;
  "games/helpers": typeof games_helpers;
  "games/m": typeof games_m;
  "games/q": typeof games_q;
  "ledger/audit": typeof ledger_audit;
  "ledger/d": typeof ledger_d;
  "ledger/m": typeof ledger_m;
  "ledger/post": typeof ledger_post;
  "ledger/q": typeof ledger_q;
  "ledger/wallets": typeof ledger_wallets;
  "lib/auth": typeof lib_auth;
  "lib/testIdentities": typeof lib_testIdentities;
  "migrations/creditsToWallets": typeof migrations_creditsToWallets;
  "money/cashoutData": typeof money_cashoutData;
  "money/cashouts": typeof money_cashouts;
  "money/d": typeof money_d;
  "money/topups": typeof money_topups;
  "notifications/d": typeof notifications_d;
  "notifications/helpers": typeof notifications_helpers;
  "notifications/m": typeof notifications_m;
  "notifications/q": typeof notifications_q;
  pcsoSync: typeof pcsoSync;
  "plays/d": typeof plays_d;
  "plays/m": typeof plays_m;
  "plays/q": typeof plays_q;
  resultValidators: typeof resultValidators;
  resultsImport: typeof resultsImport;
  "tickets/d": typeof tickets_d;
  "tickets/m": typeof tickets_m;
  "tickets/overview": typeof tickets_overview;
  "tickets/q": typeof tickets_q;
  "tickets/results": typeof tickets_results;
  "tickets/sales": typeof tickets_sales;
  "tickets/settle": typeof tickets_settle;
  "users/m": typeof users_m;
  "users/q": typeof users_q;
  "users/v": typeof users_v;
  utils: typeof utils;
}>;

/**
 * A utility for referencing Convex functions in your app's public API.
 *
 * Usage:
 * ```js
 * const myFunctionReference = api.myModule.myFunction;
 * ```
 */
export declare const api: FilterApi<
  typeof fullApi,
  FunctionReference<any, "public">
>;

/**
 * A utility for referencing Convex functions in your app's internal API.
 *
 * Usage:
 * ```js
 * const myFunctionReference = internal.myModule.myFunction;
 * ```
 */
export declare const internal: FilterApi<
  typeof fullApi,
  FunctionReference<any, "internal">
>;

export declare const components: {};
