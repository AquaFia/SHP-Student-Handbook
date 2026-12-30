/*
 * ARIA 2.0 CLOUDFLARE MESSAGE-BANK PROVIDER
 * Compatibility integration for the bridge-free Aria runtime.
 *
 * Scope:
 * - Cloudflare/Notion general companion dialogue only.
 * - Does NOT own Investigation, Episode, Knowledge, Relationship,
 *   Conversation, Trial, Settings, Diagnostics, or canonical runtime state.
 * - Embedded dialogue remains an automatic fallback.
 *
 * The default /message-banks/Aria path follows the existing companion
 * Worker convention and can be overridden before this script loads:
 *
 * window.ARIA_CLOUDFLARE_CONFIG = {
 *   workerBaseUrl: "https://...",
 *   messageBankEndpoint: "https://.../message-banks/Aria"
 * };
 */
(function installAriaCloudflareProvider(global){
  "use strict";

  const supplied =
    global.ARIA_CLOUDFLARE_CONFIG &&
    typeof global.ARIA_CLOUDFLARE_CONFIG === "object"
      ? global.ARIA_CLOUDFLARE_CONFIG
      : {};

  const workerBaseUrl =
    String(
      supplied.workerBaseUrl ||
      "https://companions.aquafia1247.workers.dev"
    ).replace(/\/+$/, "");

  const config = Object.freeze({
    enabled: supplied.enabled !== false,
    workerBaseUrl,
    healthEndpoint:
      supplied.healthEndpoint ||
      `${workerBaseUrl}/health`,
    messageBankEndpoint:
      supplied.messageBankEndpoint ||
      `${workerBaseUrl}/message-banks/Aria`,
    requestTimeoutMs:
      Number.isFinite(Number(supplied.requestTimeoutMs))
        ? Math.max(500, Number(supplied.requestTimeoutMs))
        : 5000,
    fallbackToEmbedded:
      supplied.fallbackToEmbedded !== false
  });

  const state = {
    status: "idle",
    loadedAt: null,
    lastCheckedAt: null,
    lastError: null,
    source: null,
    installedCategories: [],
    ignoredExactKnowledgeCount: 0,
    rawSchema: null
  };

  const clone=value=>{
    try{
      return typeof structuredClone === "function"
        ? structuredClone(value)
        : JSON.parse(JSON.stringify(value));
    }catch(_error){
      return value;
    }
  };

  const normalizeId=value=>
    String(value||"")
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9]+/g,"_")
      .replace(/^_+|_+$/g,"");

  const textFrom=value=>{
    if(typeof value === "string") return value.trim();
    if(Array.isArray(value)){
      if(typeof value[1] === "string") return value[1].trim();
      const item=value.find(entry=>typeof entry === "string");
      return item ? item.trim() : "";
    }
    if(value && typeof value === "object"){
      return String(
        value.text ??
        value.response ??
        value.dialogue ??
        value.message ??
        ""
      ).trim();
    }
    return "";
  };

  const stringPool=value=>{
    const source=Array.isArray(value) ? value : value == null ? [] : [value];
    return source.map(textFrom).filter(Boolean);
  };

  function normalizeBankValue(value){
    if(Array.isArray(value) || typeof value === "string"){
      return stringPool(value);
    }
    if(!value || typeof value !== "object"){
      return null;
    }

    const bandKeys=[
      "guarded","warm","soft",
      "comfortable","fond","neutral"
    ];

    const hasBands=bandKeys.some(key=>value[key] != null);
    if(hasBands){
      const result={};
      for(const key of bandKeys){
        if(value[key] != null){
          const pool=stringPool(value[key]);
          if(pool.length) result[key]=pool;
        }
      }
      return Object.keys(result).length ? result : null;
    }

    const direct=textFrom(value);
    return direct ? [direct] : null;
  }

  function normalizeExtractedEntries(entries){
    const offline={};
    const exact={};

    for(const raw of Array.isArray(entries) ? entries : []){
      if(!raw || typeof raw !== "object") continue;
      const source=String(raw.source||"").trim();
      const category=String(raw.category||raw.categoryId||"").trim();
      const text=textFrom(raw);
      if(!category || !text) continue;

      if(source === "offlineDialogue"){
        const key=category;
        const rapport=String(raw.rapport||"").trim().toLowerCase();
        if(rapport){
          if(!offline[key] || Array.isArray(offline[key])) offline[key]={};
          if(!Array.isArray(offline[key][rapport])) offline[key][rapport]=[];
          offline[key][rapport].push(text);
        }else{
          if(!Array.isArray(offline[key])) offline[key]=[];
          offline[key].push(text);
        }
      }else if(source === "exactKnowledgeAnswers"){
        const key=category;
        if(!exact[key]) exact[key]={expression:String(raw.expression||"neutral")};
        const rapport=String(raw.rapport||"guarded").trim().toLowerCase();
        exact[key][rapport]=text;
      }
    }

    return {offline,exact};
  }

  function identityPayload(data){
    const identities=data?.identities;
    if(!identities || typeof identities !== "object") return null;

    const direct =
      identities.aria ||
      identities.Aria ||
      identities["aria-matsuda"] ||
      identities["Aria Matsuda"];

    if(direct) return direct;

    const entry=Object.entries(identities).find(([key])=>
      normalizeId(key) === "aria" ||
      normalizeId(key) === "aria_matsuda"
    );
    return entry?.[1] || null;
  }

  function normalizeDocument(data){
    if(!data || typeof data !== "object"){
      throw new Error("Cloudflare message-bank response is not an object.");
    }

    const extracted =
      Array.isArray(data)
        ? normalizeExtractedEntries(data)
        : Array.isArray(data.entries)
          ? normalizeExtractedEntries(data.entries)
          : Array.isArray(data.dialogue)
            ? normalizeExtractedEntries(data.dialogue)
            : {offline:{},exact:{}};

    const identity=identityPayload(data);
    const banks =
      identity?.banks ||
      identity?.responseBanks ||
      data.banks ||
      data.responseBanks ||
      {};

    const offline={...extracted.offline};

    if(banks && typeof banks === "object"){
      for(const [key,value] of Object.entries(banks)){
        const normalized=normalizeBankValue(value);
        if(normalized) offline[key]=normalized;
      }
    }

    const explicitOffline =
      data.offlineDialogue ||
      identity?.offlineDialogue;

    if(explicitOffline && typeof explicitOffline === "object"){
      for(const [key,value] of Object.entries(explicitOffline)){
        const normalized=normalizeBankValue(value);
        if(normalized) offline[key]=normalized;
      }
    }

    const exact={
      ...extracted.exact,
      ...(
        data.exactKnowledgeAnswers &&
        typeof data.exactKnowledgeAnswers === "object"
          ? data.exactKnowledgeAnswers
          : {}
      )
    };

    return Object.freeze({
      schema:
        String(data.schema || data.Schema || "unknown"),
      offline:
        Object.freeze(clone(offline)),
      exact:
        Object.freeze(clone(exact)),
      raw:
        data
    });
  }

  function translateRapportObject(value){
    if(!value || Array.isArray(value) || typeof value !== "object") return value;

    const result={...value};

    // Aria's current offline runtime uses guarded/warm/soft for casualDay.
    // Notion exports may use guarded/comfortable/fond.
    if(!result.warm && result.comfortable) result.warm=clone(result.comfortable);
    if(!result.soft && result.fond) result.soft=clone(result.fond);

    return result;
  }

  function installNormalized(normalized, targets={}){
    const offlineTarget=targets.offlineDialogue;
    if(!offlineTarget || typeof offlineTarget !== "object"){
      throw new Error("Aria offline dialogue target is unavailable.");
    }

    const installed=[];
    for(const [key,value] of Object.entries(normalized.offline || {})){
      const safe=translateRapportObject(clone(value));
      if(
        (Array.isArray(safe) && safe.length) ||
        (safe && typeof safe === "object" && Object.keys(safe).length)
      ){
        offlineTarget[key]=safe;
        installed.push(key);
      }
    }

    // Exact knowledge is intentionally not mutated here. The bridge-free
    // runtime materializes exact answers into the canonical KnowledgeProvider
    // during bootstrap; bypassing that provider would weaken privacy/access
    // guarantees. A future Worker endpoint can feed DynamicKnowledgeRuntime
    // instead of mutating the legacy exact-answer table.
    state.ignoredExactKnowledgeCount=
      Object.keys(normalized.exact || {}).length;

    state.installedCategories=installed.slice().sort();
    state.rawSchema=normalized.schema;
    state.source=config.messageBankEndpoint;
    state.loadedAt=new Date().toISOString();
    state.status=installed.length ? "connected" : "connected-empty";
    state.lastError=null;

    return Object.freeze({
      installedCategories:Object.freeze(installed.slice()),
      ignoredExactKnowledgeCount:state.ignoredExactKnowledgeCount,
      schema:normalized.schema
    });
  }

  async function fetchJson(url, fetchImpl=global.fetch){
    const controller=
      typeof AbortController !== "undefined"
        ? new AbortController()
        : null;

    const timeout=global.setTimeout(
      ()=>controller?.abort(),
      config.requestTimeoutMs
    );

    try{
      const response=await fetchImpl(url,{
        method:"GET",
        headers:{
          "Accept":"application/json"
        },
        signal:controller?.signal
      });

      if(!response?.ok){
        throw new Error(
          `HTTP ${response?.status ?? "unknown"}`
        );
      }

      return await response.json();
    }finally{
      global.clearTimeout(timeout);
    }
  }

  async function health(fetchImpl=global.fetch){
    state.lastCheckedAt=new Date().toISOString();

    if(!config.enabled){
      state.status="disabled";
      return Object.freeze({
        ok:false,
        disabled:true
      });
    }

    try{
      const payload=await fetchJson(
        config.healthEndpoint,
        fetchImpl
      );
      const ok=
        payload?.ok !== false &&
        payload?.status !== "error";

      if(!ok){
        throw new Error(
          payload?.error ||
          "Cloudflare Worker reported unhealthy."
        );
      }

      return Object.freeze({
        ok:true,
        payload
      });
    }catch(error){
      state.lastError=
        error?.message ||
        String(error);
      return Object.freeze({
        ok:false,
        error:state.lastError
      });
    }
  }

  async function load(targets={}, options={}){
    const fetchImpl=
      options.fetchImpl ||
      global.fetch;

    state.status="loading";
    state.lastCheckedAt=new Date().toISOString();

    if(!config.enabled){
      state.status="disabled";
      return Object.freeze({
        ok:false,
        status:"disabled",
        fallback:true
      });
    }

    try{
      if(options.skipHealth !== true){
        const healthResult=await health(fetchImpl);
        if(!healthResult.ok){
          throw new Error(
            healthResult.error ||
            "Cloudflare Worker health check failed."
          );
        }
      }

      const data=await fetchJson(
        config.messageBankEndpoint,
        fetchImpl
      );

      const normalized=
        normalizeDocument(data);

      const installed=
        installNormalized(
          normalized,
          targets
        );

      return Object.freeze({
        ok:true,
        status:state.status,
        fallback:false,
        ...installed
      });
    }catch(error){
      state.status=
        config.fallbackToEmbedded
          ? "fallback"
          : "error";
      state.lastError=
        error?.message ||
        String(error);

      return Object.freeze({
        ok:false,
        status:state.status,
        fallback:
          config.fallbackToEmbedded,
        error:state.lastError
      });
    }
  }

  function snapshot(){
    return Object.freeze({
      config:Object.freeze({...config}),
      state:Object.freeze(clone(state))
    });
  }

  global.AriaCloudflareProvider=Object.freeze({
    providerId:
      "aria-cloudflare-message-bank-provider-v1",
    config,
    normalizeDocument,
    installNormalized,
    health,
    load,
    snapshot
  });
})(window);
