#!/usr/bin/env node
/**
 * Aplica o fix oficial do WhiskeySockets/Baileys PR #3020 (Issue #2737)
 * em versões 7.1.x (anteriores à 7.2.0) para corrigir erro ao escanear o QR Code:
 *
 * 1. messages-recv.js: usa optional chaining `authState.creds.me?.id` no sendMessageAck,
 *    pois notificações pré-pareamento (`companion_reg_refresh`) chegam antes de `creds.me` existir.
 * 2. socket.js: trata `CB:notification,type:companion_reg_refresh` rotacionando `creds.advSecretKey`,
 *    emitindo `creds.update` e re-renderizando o QR Code atual com o novo segredo.
 */

const fs = require("fs");
const path = require("path");

const baileysRoot = path.join(process.cwd(), "node_modules", "@whiskeysockets", "baileys");
const messagesRecvPath = path.join(baileysRoot, "lib", "Socket", "messages-recv.js");
const socketPath = path.join(baileysRoot, "lib", "Socket", "socket.js");

if (!fs.existsSync(messagesRecvPath) || !fs.existsSync(socketPath)) {
  console.error("[patch-baileys-qr] Arquivos do @whiskeysockets/baileys não encontrados em:", baileysRoot);
  process.exit(1);
}

// 1. Patch messages-recv.js
{
  let content = fs.readFileSync(messagesRecvPath, "utf8");
  const fixedNeedle = "buildAckStanza(node, errorCode, authState.creds.me?.id)";
  const buggyNeedle = "buildAckStanza(node, errorCode, authState.creds.me.id)";

  if (content.includes(fixedNeedle)) {
    console.log("[patch-baileys-qr] messages-recv.js já está corrigido.");
  } else if (content.includes(buggyNeedle)) {
    content = content.replace(buggyNeedle, fixedNeedle);
    fs.writeFileSync(messagesRecvPath, content, "utf8");
    console.log("[patch-baileys-qr] messages-recv.js corrigido (creds.me?.id no sendMessageAck).");
  } else {
    console.error("[patch-baileys-qr] Padrão esperado não encontrado em messages-recv.js.");
    process.exit(1);
  }
}

// 2. Patch socket.js
{
  let content = fs.readFileSync(socketPath, "utf8");
  const normalized = content.replace(/\r\n/g, "\n");

  if (normalized.includes("CB:notification,type:companion_reg_refresh")) {
    console.log("[patch-baileys-qr] socket.js já possui handler de companion_reg_refresh.");
    process.exit(0);
  }

  let updated = normalized;

  // 2a. Garantir import de randomBytes (7.1.x já importa)
  if (!updated.includes("randomBytes")) {
    console.error("[patch-baileys-qr] randomBytes não está importado em socket.js.");
    process.exit(1);
  }

  // 2b. Declarar refreshPairingQR junto a qrTimer
  const qrTimerDecl = "    let qrTimer;\n";
  if (!updated.includes(qrTimerDecl)) {
    console.error("[patch-baileys-qr] Declaração `let qrTimer;` não encontrada em socket.js.");
    process.exit(1);
  }
  updated = updated.replace(
    qrTimerDecl,
    "    let qrTimer;\n    let refreshPairingQR;\n"
  );

  // 2c. Limpar refreshPairingQR em todos os clearTimeout(qrTimer);
  const clearQrNeedle = "clearTimeout(qrTimer);";
  if (!updated.includes(clearQrNeedle)) {
    console.error("[patch-baileys-qr] `clearTimeout(qrTimer);` não encontrado em socket.js.");
    process.exit(1);
  }
  updated = updated.replaceAll(
    clearQrNeedle,
    "clearTimeout(qrTimer);\n            refreshPairingQR = undefined;"
  );

  // 2d. Atualizar handler pair-device e adicionar CB:notification,type:companion_reg_refresh
  const pairDeviceOld = [
    "        const advB64 = creds.advSecretKey;",
    "        let qrMs = qrTimeout || 60000; // time to let a QR live",
    "        const genPairQR = () => {",
    "            if (!ws.isOpen) {",
    "                return;",
    "            }",
    "            const refNode = refNodes.shift();",
    "            if (!refNode) {",
    "                void onConnectionEnd(new Boom('QR refs attempts ended', { statusCode: DisconnectReason.timedOut }), 'local');",
    "                return;",
    "            }",
    "            const ref = refNode.content.toString('utf-8');",
    "            const qr = buildPairingQRData(ref, noiseKeyB64, identityKeyB64, advB64, browser);",
    "            ev.emit('connection.update', { qr });",
    "            qrTimer = setTimeout(genPairQR, qrMs);",
    "            qrMs = qrTimeout || 20000; // shorter subsequent qrs",
    "        };",
    "        genPairQR();",
    "    });",
  ].join("\n");

  // Fallback para 7.0.0-rc13 caso rode antes do upgrade (usa `end(` em vez de `onConnectionEnd(`)
  const pairDeviceOldRc13 = [
    "        const advB64 = creds.advSecretKey;",
    "        let qrMs = qrTimeout || 60000; // time to let a QR live",
    "        const genPairQR = () => {",
    "            if (!ws.isOpen) {",
    "                return;",
    "            }",
    "            const refNode = refNodes.shift();",
    "            if (!refNode) {",
    "                void end(new Boom('QR refs attempts ended', { statusCode: DisconnectReason.timedOut }));",
    "                return;",
    "            }",
    "            const ref = refNode.content.toString('utf-8');",
    "            const qr = buildPairingQRData(ref, noiseKeyB64, identityKeyB64, advB64, browser);",
    "            ev.emit('connection.update', { qr });",
    "            qrTimer = setTimeout(genPairQR, qrMs);",
    "            qrMs = qrTimeout || 20000; // shorter subsequent qrs",
    "        };",
    "        genPairQR();",
    "    });",
  ].join("\n");

  const makePairDeviceNew = (endCall) =>
    [
      "        let currentRef;",
      "        const renderQR = (ref) => {",
      "            const qr = buildPairingQRData(ref, noiseKeyB64, identityKeyB64, creds.advSecretKey, browser);",
      "            ev.emit('connection.update', { qr });",
      "        };",
      "        refreshPairingQR = () => {",
      "            if (currentRef && ws.isOpen) {",
      "                renderQR(currentRef);",
      "            }",
      "        };",
      "        let qrMs = qrTimeout || 60000; // time to let a QR live",
      "        const genPairQR = () => {",
      "            if (!ws.isOpen) {",
      "                return;",
      "            }",
      "            const refNode = refNodes.shift();",
      "            if (!refNode) {",
      `                ${endCall}`,
      "                return;",
      "            }",
      "            currentRef = refNode.content.toString('utf-8');",
      "            renderQR(currentRef);",
      "            qrTimer = setTimeout(genPairQR, qrMs);",
      "            qrMs = qrTimeout || 20000; // shorter subsequent qrs",
      "        };",
      "        genPairQR();",
      "    });",
      "    ws.on('CB:notification,type:companion_reg_refresh', (node) => {",
      "        if (!getBinaryNodeChild(node, 'companion_reg_refresh') && !getBinaryNodeChild(node, 'pair-device-rotate-qr')) {",
      "            logger.warn({ attrs: node.attrs }, 'companion_reg_refresh without an expected child, ignoring');",
      "            return;",
      "        }",
      "        if (creds.me) {",
      "            logger.debug('ignoring companion_reg_refresh: pairing already completed or in progress');",
      "            return;",
      "        }",
      "        creds.advSecretKey = randomBytes(32).toString('base64');",
      "        ev.emit('creds.update', { advSecretKey: creds.advSecretKey });",
      "        logger.info('rotated adv secret on companion_reg_refresh');",
      "        refreshPairingQR?.();",
      "    });",
    ].join("\n");

  if (updated.includes(pairDeviceOld)) {
    updated = updated.replace(
      pairDeviceOld,
      makePairDeviceNew(
        "void onConnectionEnd(new Boom('QR refs attempts ended', { statusCode: DisconnectReason.timedOut }), 'local');"
      )
    );
  } else if (updated.includes(pairDeviceOldRc13)) {
    updated = updated.replace(
      pairDeviceOldRc13,
      makePairDeviceNew(
        "void end(new Boom('QR refs attempts ended', { statusCode: DisconnectReason.timedOut }));"
      )
    );
  } else {
    console.error("[patch-baileys-qr] Bloco pair-device esperado não encontrado em socket.js.");
    process.exit(1);
  }

  fs.writeFileSync(socketPath, updated, "utf8");
  console.log("[patch-baileys-qr] socket.js corrigido (companion_reg_refresh + rotação de advSecretKey).");
}
