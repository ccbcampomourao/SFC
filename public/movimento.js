// ============================================================================
// movimento.js — efeitos do visual novo (nov/2026). Nada aqui muda dados ou lógica.
// - saudação no topo de cada página ("Boa tarde, Bruno · terça-feira, 24 de novembro");
// - marcador do menu que desliza até o item sob o mouse e volta para a página atual;
// - brilho na borda dos cartões que segue o mouse + inclinação 3D leve nos indicadores;
// - pílula que desliza nos filtros em trilho (Todas / Pendentes / ...).
// Regras anti-"flick": só mexe em transform/opacity/variáveis CSS; um único listener
// por tipo (delegação), atualizado no máximo uma vez por quadro; não reanima quando a
// página se redesenha; desliga tudo com "reduzir movimento" ou em tela de toque.
// ============================================================================
(() => {
  const calmo = matchMedia("(prefers-reduced-motion: reduce)").matches;
  const temMouse = matchMedia("(hover: hover) and (pointer: fine)").matches;

  // ---------- saudação ----------
  function nomeUsuario() {
    let n = "";
    try { n = localStorage.getItem("prumo-nome") || ""; } catch {}
    if (!n) n = (document.getElementById("usuario-logado")?.textContent || "").trim();
    n = n.split(/\s+/)[0] || "";
    return n ? n.charAt(0).toUpperCase() + n.slice(1) : "";
  }
  function saudar() {
    const tit = document.querySelector(".faixa-titulo");
    if (!tit || tit.querySelector(".saudacao")) return;
    const nome = nomeUsuario();
    if (!nome) return;
    const h = new Date().getHours();
    const dia = new Date().toLocaleDateString("pt-BR", { weekday: "long", day: "numeric", month: "long" });
    const s = document.createElement("small");
    s.className = "saudacao";
    s.innerHTML = `${h < 12 ? "Bom dia" : h < 18 ? "Boa tarde" : "Boa noite"}, <b></b> · ${dia}`;
    s.querySelector("b").textContent = nome;
    tit.prepend(s);
  }

  // ---------- marcador do menu ----------
  function menu() {
    const nav = document.querySelector(".app-nav");
    if (!nav || nav.querySelector(".nav-realce")) return;
    const r = document.createElement("span");
    r.className = "nav-realce";
    nav.prepend(r);
    nav.classList.add("com-realce");
    const ir = (link) => {
      if (!link) { r.classList.remove("pronto"); return; }
      r.style.transform = `translateY(${link.offsetTop}px)`;
      r.style.height = link.offsetHeight + "px";
    };
    const ativo = () => nav.querySelector(".app-nav-link.ativo");
    // posição inicial sem animar (senão ele "voa" do topo ao abrir a página)
    r.style.transition = "none";
    ir(ativo());
    r.getBoundingClientRect();
    r.style.transition = "";
    if (ativo()) r.classList.add("pronto");
    if (calmo) return;
    nav.addEventListener("pointerover", (e) => { const l = e.target.closest(".app-nav-link"); if (l) { ir(l); r.classList.add("pronto"); } });
    nav.addEventListener("pointerleave", () => { const a = ativo(); ir(a); if (!a) r.classList.remove("pronto"); });
  }

  // ---------- pílula dos filtros em trilho ----------
  function trilho(cont) {
    if (cont.querySelector(".trilho-pilula")) return;
    const p = document.createElement("span");
    p.className = "trilho-pilula";
    cont.prepend(p);
    cont.classList.add("com-pilula");
    let primeira = true;
    const mover = () => {
      const b = cont.querySelector("button.ativo");
      if (!b) { p.style.width = "0px"; return; }
      if (primeira || calmo) p.style.transition = "none";
      p.style.width = b.offsetWidth + "px";
      p.style.transform = `translateX(${b.offsetLeft}px)`;
      if (primeira || calmo) { p.getBoundingClientRect(); p.style.transition = ""; primeira = false; }
    };
    mover();
    new MutationObserver(mover).observe(cont, { subtree: true, attributes: true, attributeFilter: ["class"] });
    addEventListener("resize", mover, { passive: true });
    document.fonts?.ready.then(mover);
  }

  // ---------- brilho na borda + 3D leve ----------
  const SEL_LUZ = ".kpi2, .kpi-card, .grupo-kpi, .painel-esquerdo, .painel, .sf-card, .card-login";
  const SEL_INCLINA = ".kpi2, .kpi-card";
  let alvo = null, ultimoEv = null, agendado = false;
  function aplicar() {
    agendado = false;
    const e = ultimoEv;
    if (!e) return;
    const c = e.target.closest ? e.target.closest(SEL_LUZ) : null;
    if (alvo && alvo !== c) soltar(alvo);
    if (!c) { alvo = null; return; }
    if (!c.classList.contains("luz")) c.classList.add("luz");
    const r = c.getBoundingClientRect();
    const x = (e.clientX - r.left) / r.width, y = (e.clientY - r.top) / r.height;
    c.style.setProperty("--mx", (x * 100).toFixed(1) + "%");
    c.style.setProperty("--my", (y * 100).toFixed(1) + "%");
    if (c.matches(SEL_INCLINA)) {
      if (!c.classList.contains("inclina")) c.classList.add("inclina");
      c.style.setProperty("--ry", ((x - .5) * 7).toFixed(2) + "deg");
      c.style.setProperty("--rx", ((.5 - y) * 7).toFixed(2) + "deg");
    }
    c.classList.add("luz-on");
    alvo = c;
  }
  function soltar(c) {
    c.classList.remove("luz-on");
    c.style.removeProperty("--rx");
    c.style.removeProperty("--ry");
  }
  function luzes() {
    if (calmo || !temMouse) return;
    document.addEventListener("pointermove", (e) => {
      if (e.pointerType !== "mouse") return;
      ultimoEv = e;
      if (!agendado) { agendado = true; requestAnimationFrame(aplicar); }
    }, { passive: true });
    document.addEventListener("pointerleave", () => { if (alvo) soltar(alvo); alvo = null; });
    // ao arrastar (empresas entre grupos), nada de inclinar
    document.addEventListener("dragstart", () => { if (alvo) soltar(alvo); alvo = null; }, true);
  }

  // ---------- liga tudo ----------
  function iniciar() {
    menu();
    document.querySelectorAll(".filtros-status").forEach(trilho);
    luzes();
    saudar();
    // o nome do usuário chega junto com os dados: tenta de novo quando a página fica pronta
    if (!document.querySelector(".saudacao")) {
      const ob = new MutationObserver(() => { if (document.body.classList.contains("dados-prontos")) { saudar(); ob.disconnect(); } });
      ob.observe(document.body, { attributes: true, attributeFilter: ["class"] });
    }
  }
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", iniciar);
  else iniciar();
})();
