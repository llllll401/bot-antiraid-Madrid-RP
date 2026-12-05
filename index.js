const {
  ActionRowBuilder, ButtonBuilder, ButtonStyle, Client, EmbedBuilder, GatewayIntentBits, SlashCommandBuilder,
  ModalBuilder, TextInputBuilder, TextInputStyle, UserSelectMenuBuilder,
  RoleSelectMenuBuilder, StringSelectMenuBuilder, StringSelectMenuOptionBuilder
} = require('discord.js');
const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');

const configPath = path.join(__dirname, 'config.json');
const config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
if (!config.token || /^(COLLER_|REMPLACER_|YOUR_)/i.test(config.token)) throw new Error('Renseignez le vrai token dans config.json');
if (!/^\d{17,20}$/.test(config.guildId || '')) throw new Error('Renseignez un guildId Discord valide dans config.json');
for (const field of ['absenceBoardChannelId', 'absenceRequestChannelId', 'absenceReviewChannelId', 'sanctionPanelChannelId', 'sanctionLogChannelId']) {
  if (!/^\d{17,20}$/.test(config[field] || '')) throw new Error(`Renseignez ${field} dans config.json`);
}
if (Boolean(config.salon_ping) !== Boolean(config.role_ping)) throw new Error('Renseignez à la fois salon_ping et role_ping dans config.json, ou laissez les deux vides.');
for (const field of ['salon_ping', 'role_ping']) {
  if (config[field] && !/^\d{17,20}$/.test(config[field])) throw new Error(`ID invalide pour ${field} dans config.json`);
}
if (config.watchedRoleId && !/^\d{17,20}$/.test(config.watchedRoleId)) throw new Error('ID invalide pour watchedRoleId dans config.json');
for (const key of ['warn1', 'warn2', 'suspension3Days']) {
  if (!/^\d{17,20}$/.test(config.sanctionRoles?.[key] || '')) throw new Error(`Renseignez sanctionRoles.${key} dans config.json`);
}
if (new Set(Object.values(config.sanctionRoles)).size !== 3) throw new Error('Chaque sanction doit avoir un ID de rôle différent.');
const sanctionDurations = config.sanctionDurationsDays || { warn1: 7, warn2: 7, suspension3Days: 3 };
for (const key of ['warn1', 'warn2', 'suspension3Days']) {
  if (!Number.isFinite(sanctionDurations[key]) || sanctionDurations[key] <= 0 || sanctionDurations[key] > 3650) throw new Error(`Durée invalide pour ${key} dans config.json`);
}
const guildId = config.guildId;
const statePath = path.join(__dirname, 'absences.json');
const roleWatchStatePath = path.join(__dirname, 'role-watch.json');
const timezone = config.timezone || 'Europe/Paris';
const dateFormatter = new Intl.DateTimeFormat('fr-FR', {
  timeZone: timezone, day: '2-digit', month: '2-digit', year: 'numeric',
  hour: '2-digit', minute: '2-digit', hourCycle: 'h23'
});
const client = new Client({ intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMembers] });
const AUTO_ROLE_COMMAND_NAME = 'sanctions-auto-role';
const WARN_CLEANUP_COMMAND_NAME = 'nettoyer-warns';
const autoRoleCommand = new SlashCommandBuilder().setName(AUTO_ROLE_COMMAND_NAME)
  .setDescription('Activer ou désactiver la remise automatique des rôles de sanction')
  .addBooleanOption(option => option.setName('actif').setDescription('Activer la remise automatique').setRequired(true));
const warnCleanupCommand = new SlashCommandBuilder().setName(WARN_CLEANUP_COMMAND_NAME)
  .setDescription('Retirer les Warn aux personnes sans le rôle surveillé');

async function ensureAutoRoleCommand() {
  const guild = await client.guilds.fetch(guildId);
  const commands = await guild.commands.fetch();
  for (const commandData of [autoRoleCommand.toJSON(), warnCleanupCommand.toJSON()]) {
    const existing = commands.find(command => command.name === commandData.name);
    if (existing) await guild.commands.edit(existing.id, commandData);
    else await guild.commands.create(commandData);
  }
}

function emptyState() { return { boardMessageId: null, requestPanelMessageId: null, sanctionPanelMessageId: null, autoRestoreSanctionRoles: true, absences: [], sanctions: [] }; }
function isSnowflake(value) { return typeof value === 'string' && /^\d{17,20}$/.test(value); }
function loadState() {
  let parsed;
  try { parsed = JSON.parse(fs.readFileSync(statePath, 'utf8')); }
  catch (error) {
    if (error.code === 'ENOENT') return emptyState();
    const backupPath = `${statePath}.corrupt-${Date.now()}`;
    try { fs.renameSync(statePath, backupPath); } catch {}
    console.error(`Le fichier d’absences est illisible; copie de secours: ${backupPath}`, error.message);
    return emptyState();
  }
  if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.absences)) {
    const backupPath = `${statePath}.corrupt-${Date.now()}`;
    try { fs.renameSync(statePath, backupPath); } catch {}
    console.error(`Format de ${statePath} invalide; fichier sauvegardé sous ${backupPath}.`);
    return emptyState();
  }
  const absences = parsed.absences.filter(a => a && typeof a === 'object' && typeof a.id === 'string' &&
    isSnowflake(a.userId) && typeof a.reason === 'string' && Number.isFinite(a.startAt) && Number.isFinite(a.endAt) &&
    a.endAt > a.startAt && ['pending', 'approved', 'rejected', 'cancelled'].includes(a.status));
  const rawSanctions = Array.isArray(parsed.sanctions) ? parsed.sanctions : [];
  const sanctions = rawSanctions.filter(s => s && typeof s === 'object' && typeof s.id === 'string' &&
    isSnowflake(s.userId) && isSnowflake(s.moderatorId) && typeof s.reason === 'string' &&
    ['warn1', 'warn2', 'suspension3Days'].includes(s.type) && ['active', 'expired', 'cleared', 'revoked', 'failed'].includes(s.status) &&
    Number.isFinite(s.issuedAt) && Number.isFinite(s.expiresAt) && s.expiresAt > s.issuedAt);
  if (absences.length !== parsed.absences.length || sanctions.length !== rawSanctions.length) console.warn('Certaines entrées invalides de absences.json ont été ignorées.');
  return {
    boardMessageId: isSnowflake(parsed.boardMessageId) ? parsed.boardMessageId : null,
    requestPanelMessageId: isSnowflake(parsed.requestPanelMessageId) ? parsed.requestPanelMessageId : null,
    sanctionPanelMessageId: isSnowflake(parsed.sanctionPanelMessageId) ? parsed.sanctionPanelMessageId : null,
    autoRestoreSanctionRoles: parsed.autoRestoreSanctionRoles !== false,
    absences, sanctions
  };
}
const state = loadState();
function saveState() {
  const tmp = `${statePath}.tmp`;
  let fd;
  try {
    fd = fs.openSync(tmp, 'w', 0o600);
    fs.writeFileSync(fd, `${JSON.stringify(state, null, 2)}\n`);
    fs.fsyncSync(fd);
    fs.closeSync(fd); fd = undefined;
    fs.renameSync(tmp, statePath);
  } catch (error) {
    if (fd !== undefined) try { fs.closeSync(fd); } catch {}
    try { fs.unlinkSync(tmp); } catch {}
    throw error;
  }
}
function emptyRoleWatchState() { return { watchedRoleId: null, snapshotUserIds: null, pendingRemovalUserIds: [] }; }
function loadRoleWatchState() {
  try {
    const parsed = JSON.parse(fs.readFileSync(roleWatchStatePath, 'utf8'));
    if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.pendingRemovalUserIds) ||
        (parsed.snapshotUserIds !== null && !Array.isArray(parsed.snapshotUserIds))) throw new Error('format invalide');
    return {
      watchedRoleId: isSnowflake(parsed.watchedRoleId) ? parsed.watchedRoleId : null,
      snapshotUserIds: Array.isArray(parsed.snapshotUserIds) ? [...new Set(parsed.snapshotUserIds.filter(isSnowflake))] : null,
      pendingRemovalUserIds: [...new Set(parsed.pendingRemovalUserIds.filter(isSnowflake))]
    };
  } catch (error) {
    if (error.code === 'ENOENT') return emptyRoleWatchState();
    const backupPath = `${roleWatchStatePath}.corrupt-${Date.now()}`;
    try { fs.renameSync(roleWatchStatePath, backupPath); } catch {}
    console.error(`Le fichier de suivi du rôle est illisible; copie de secours: ${backupPath}`, error.message);
    return emptyRoleWatchState();
  }
}
let roleWatchState = loadRoleWatchState();
function saveRoleWatchState() {
  const tmp = `${roleWatchStatePath}.tmp`;
  let fd;
  try {
    fd = fs.openSync(tmp, 'w', 0o600);
    fs.writeFileSync(fd, `${JSON.stringify(roleWatchState, null, 2)}\n`);
    fs.fsyncSync(fd);
    fs.closeSync(fd); fd = undefined;
    fs.renameSync(tmp, roleWatchStatePath);
  } catch (error) {
    if (fd !== undefined) try { fs.closeSync(fd); } catch {}
    try { fs.unlinkSync(tmp); } catch {}
    throw error;
  }
}
function dateParts(timestamp) {
  return Object.fromEntries(dateFormatter.formatToParts(new Date(timestamp)).filter(p => p.type !== 'literal').map(p => [p.type, Number(p.value)]));
}
function toTimestamp(input) {
  const match = /^(\d{2})\/(\d{2})\/(\d{4}) (\d{2}):(\d{2})$/.exec(input.trim());
  if (!match) throw new Error('Format attendu : JJ/MM/AAAA HH:MM (ex. 05/11/2026 14:30).');
  const [, dd, mm, yyyy, hh, min] = match.map(Number);
  const naive = Date.UTC(yyyy, mm - 1, dd, hh, min);
  const calendar = new Date(naive);
  if (calendar.getUTCFullYear() !== yyyy || calendar.getUTCMonth() !== mm - 1 || calendar.getUTCDate() !== dd || hh > 23 || min > 59) {
    throw new Error('Date ou heure invalide.');
  }
  const wanted = { day: dd, month: mm, year: yyyy, hour: hh, minute: min };
  let guess = naive;
  for (let i = 0; i < 4; i++) {
    const p = dateParts(guess);
    const representedAsUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute);
    guess = naive - (representedAsUtc - guess);
  }
  const actual = dateParts(guess);
  if (Object.keys(wanted).some(key => wanted[key] !== actual[key])) throw new Error(`Cette date/heure n’existe pas dans le fuseau ${timezone} (changement d’heure).`);
  return guess;
}
function displayDate(timestamp) { return dateFormatter.format(new Date(timestamp)); }
function safeText(value, max = 500) { return String(value || '').replace(/@/g, '@\u200b').slice(0, max); }
function createPanelEmbed() {
  return new EmbedBuilder().setColor(0x5865f2).setTitle('Déclarer une absence')
    .setDescription('Clique sur le bouton ci-dessous puis indique le motif, la date et l’heure de départ et de retour. Les dates sont au format **JJ/MM/AAAA HH:MM** (heure locale du serveur).')
    .setFooter({ text: 'Une demande sera envoyée au salon de validation.' });
}
function createPanelRow() {
  return new ActionRowBuilder().addComponents(
    new ButtonBuilder().setCustomId('absence:create').setLabel('Créer une demande d’absence').setStyle(ButtonStyle.Primary),
    new ButtonBuilder().setCustomId('absence:cancel-open').setLabel('Retirer une absence').setStyle(ButtonStyle.Secondary)
  );
}
function createRequestModal() {
  return new ModalBuilder().setCustomId('absence:submit').setTitle('Demande d’absence').addComponents(
    new ActionRowBuilder().addComponents(new TextInputBuilder().setCustomId('reason').setLabel('Motif de l’absence').setStyle(TextInputStyle.Paragraph).setMaxLength(800).setRequired(true)),
    new ActionRowBuilder().addComponents(new TextInputBuilder().setCustomId('start').setLabel('Départ (JJ/MM/AAAA HH:MM)').setPlaceholder('05/11/2026 14:30').setStyle(TextInputStyle.Short).setMaxLength(16).setRequired(true)),
    new ActionRowBuilder().addComponents(new TextInputBuilder().setCustomId('end').setLabel('Retour (JJ/MM/AAAA HH:MM)').setPlaceholder('08/11/2026 18:00').setStyle(TextInputStyle.Short).setMaxLength(16).setRequired(true))
  );
}
function formatReviewEmbed(absence) {
  const cancelled = absence.status === 'cancelled';
  const title = absence.status === 'pending' ? 'Demande d’absence à traiter' : cancelled ? 'Absence annulée par la personne' : `Demande ${absence.status === 'approved' ? 'acceptée' : 'refusée'}`;
  const color = absence.status === 'pending' ? 0xf1c40f : absence.status === 'approved' ? 0x2ecc71 : cancelled ? 0x95a5a6 : 0xe74c3c;
  return new EmbedBuilder().setColor(color).setTitle(title)
    .setDescription(`**Personne :** <@${absence.userId}>\n**Motif :** ${safeText(absence.reason)}\n**Départ :** ${displayDate(absence.startAt)}\n**Retour :** ${displayDate(absence.endAt)}${absence.decisionReason ? `\n**Motif du refus :** ${safeText(absence.decisionReason)}` : ''}${cancelled ? `\n**Annulée le :** ${displayDate(absence.cancelledAt || Date.now())}` : ''}`)
    .setFooter({ text: `Demande ${absence.id}` }).setTimestamp(absence.createdAt);
}
function reviewButtons(absence) {
  return new ActionRowBuilder().addComponents(
    new ButtonBuilder().setCustomId(`absence:approve:${absence.id}`).setLabel('Accepter').setStyle(ButtonStyle.Success).setDisabled(absence.status !== 'pending'),
    new ButtonBuilder().setCustomId(`absence:reject:${absence.id}`).setLabel('Refuser').setStyle(ButtonStyle.Danger).setDisabled(absence.status !== 'pending')
  );
}
function boardEmbed() {
  const now = Date.now();
  const current = state.absences.filter(a => a.status === 'approved' && a.startAt <= now && a.endAt > now).sort((a, b) => a.endAt - b.endAt);
  const embed = new EmbedBuilder().setColor(0x3498db).setTitle('Absences en cours').setTimestamp();
  if (!current.length) embed.setDescription('Aucune absence en cours.');
  else embed.setDescription(current.slice(0, 25).map(a => `• <@${a.userId}> — **${safeText(a.reason, 180)}**\n  Retour prévu : ${displayDate(a.endAt)}`).join('\n\n').slice(0, 4000));
  embed.setFooter({ text: `Mis à jour chaque minute • Fuseau : ${timezone}` });
  return embed;
}
async function fetchTextChannel(id) {
  const channel = await client.channels.fetch(id).catch(() => null);
  if (!channel?.isTextBased() || !channel.messages || channel.guildId !== guildId) throw new Error(`Le salon ${id} est introuvable, inaccessible ou n’appartient pas au serveur configuré.`);
  return channel;
}
async function ensureMessage(channelId, stateKey, payload) {
  const channel = await fetchTextChannel(channelId);
  const existingId = state[stateKey];
  if (existingId) {
    const existing = await channel.messages.fetch(existingId).catch(() => null);
    if (existing && existing.author.id === client.user.id) {
      await existing.edit(payload);
      return existing;
    }
  }
  const message = await channel.send(payload);
  state[stateKey] = message.id;
  saveState();
  return message;
}
let boardRefreshRunning = false;
async function refreshBoard() {
  if (boardRefreshRunning) return;
  boardRefreshRunning = true;
  try {
    const before = state.absences.length;
    state.absences = state.absences.filter(a => a.status !== 'rejected' && !(a.status === 'approved' && a.endAt <= Date.now()));
    if (state.absences.length !== before) saveState();
    await ensureMessage(config.absenceBoardChannelId, 'boardMessageId', { embeds: [boardEmbed()], allowedMentions: { parse: [] } });
  }
  catch (error) { console.error('Mise à jour du panneau des absences impossible :', error.message); }
  finally { boardRefreshRunning = false; }
}
async function ensureRequestPanel() {
  try { await ensureMessage(config.absenceRequestChannelId, 'requestPanelMessageId', { embeds: [createPanelEmbed()], components: [createPanelRow()] }); }
  catch (error) { console.error('Panneau de demande d’absence impossible :', error.message); }
}
async function postReview(absence) {
  const channel = await fetchTextChannel(config.absenceReviewChannelId);
  let message = absence.reviewMessageId ? await channel.messages.fetch(absence.reviewMessageId).catch(() => null) : null;
  const payload = { embeds: [formatReviewEmbed(absence)], components: [reviewButtons(absence)], allowedMentions: { users: [absence.userId], parse: [] } };
  if (message) await message.edit(payload);
  else {
    message = await channel.send(payload);
    absence.reviewMessageId = message.id;
    saveState();
  }
}
async function restorePendingReviews() {
  for (const absence of state.absences.filter(a => a.status === 'pending' || (a.status === 'cancelled' && a.reviewSyncPending))) {
    try {
      await postReview(absence);
      if (absence.status === 'cancelled' && absence.reviewSyncPending) { delete absence.reviewSyncPending; saveState(); }
    } catch (error) { console.error(`Restauration de la demande ${absence.id} impossible :`, error.message); }
  }
}
async function submitAbsence(interaction) {
  let startAt, endAt;
  try {
    startAt = toTimestamp(interaction.fields.getTextInputValue('start'));
    endAt = toTimestamp(interaction.fields.getTextInputValue('end'));
    if (endAt <= startAt) throw new Error('Le retour doit être après le départ.');
  } catch (error) { return interaction.reply({ content: error.message, ephemeral: true }); }
  const reason = interaction.fields.getTextInputValue('reason').trim();
  if (!reason) return interaction.reply({ content: 'Le motif ne peut pas être vide.', ephemeral: true });
  const absence = {
    id: randomUUID(), userId: interaction.user.id,
    reason, startAt, endAt,
    status: 'pending', createdAt: Date.now(), reviewMessageId: null
  };
  await interaction.deferReply({ ephemeral: true });
  state.absences.push(absence);
  try {
    saveState();
    await postReview(absence);
  } catch (error) {
    state.absences = state.absences.filter(a => a.id !== absence.id);
    try { saveState(); } catch (saveError) { console.error('Rollback de demande impossible :', saveError); }
    console.error('Création de la demande impossible :', error);
    return interaction.editReply('Impossible d’enregistrer/envoyer la demande. Préviens un administrateur.');
  }
  return interaction.editReply('Ta demande d’absence a été envoyée pour validation.');
}
const cancellationWizardByMessage = new Map();
const absenceCancellationInFlight = new Set();
function cancellableAbsences(userId) {
  const now = Date.now();
  return state.absences.filter(a => a.userId === userId && ['pending', 'approved'].includes(a.status) && a.endAt > now)
    .sort((a, b) => a.startAt - b.startAt).slice(0, 25);
}
function cancellationComponents(w) {
  const options = (w.options || []).slice(0, 25).map(a => {
    const label = `${displayDate(a.startAt)} — ${safeText(a.reason, 65)}`.slice(0, 100);
    const status = a.status === 'pending' ? 'En attente de validation' : a.startAt <= Date.now() ? 'En cours' : 'À venir';
    return new StringSelectMenuOptionBuilder().setLabel(label).setDescription(status).setValue(a.id).setDefault(w.absenceId === a.id);
  });
  return [
    new ActionRowBuilder().addComponents(new StringSelectMenuBuilder().setCustomId('absence:cancel-select').setPlaceholder('Choisir une absence à retirer').setMinValues(1).setMaxValues(1).addOptions(options)),
    new ActionRowBuilder().addComponents(new ButtonBuilder().setCustomId('absence:cancel-confirm').setLabel('Confirmer la suppression').setStyle(ButtonStyle.Danger).setDisabled(!w.absenceId))
  ];
}
async function openCancellationWizard(interaction) {
  const options = cancellableAbsences(interaction.user.id);
  if (!options.length) return interaction.reply({ content: 'Tu n’as aucune absence à venir ou en cours à retirer.', ephemeral: true });
  const w = { ownerId: interaction.user.id, absenceId: null, options };
  const response = await interaction.reply({ content: 'Voici tes absences à venir ou en cours (ainsi que tes demandes en attente). Choisis celle que tu veux retirer.', components: cancellationComponents(w), ephemeral: true, withResponse: true, allowedMentions: { parse: [] } });
  const message = response.resource?.message;
  if (!message) throw new Error('Impossible de récupérer la réponse éphémère du formulaire de retrait d’absence.');
  cancellationWizardByMessage.set(message.id, w);
  const timer = setTimeout(() => cancellationWizardByMessage.delete(message.id), 15 * 60_000); timer.unref?.();
}
async function handleAbsenceCancellation(interaction) {
  if (interaction.isButton() && interaction.customId === 'absence:cancel-open') {
    if (interaction.guildId !== guildId || interaction.channelId !== config.absenceRequestChannelId) {
      await interaction.reply({ content: 'Utilise le bouton du salon de demandes configuré.', ephemeral: true }); return true;
    }
    await openCancellationWizard(interaction); return true;
  }
  if (interaction.isStringSelectMenu() && interaction.customId === 'absence:cancel-select') {
    const w = cancellationWizardByMessage.get(interaction.message?.id);
    if (!w || w.ownerId !== interaction.user.id || interaction.channelId !== config.absenceRequestChannelId) {
      await interaction.reply({ content: 'Ce formulaire a expiré ou ne t’appartient pas.', ephemeral: true }); return true;
    }
    const options = cancellableAbsences(interaction.user.id);
    const selected = options.find(a => a.id === interaction.values[0]);
    if (!selected) { await interaction.update({ content: 'Cette absence n’est plus disponible.', components: [] }); cancellationWizardByMessage.delete(interaction.message.id); return true; }
    w.options = options; w.absenceId = selected.id;
    await interaction.update({ content: `Confirme le retrait de **${displayDate(selected.startAt)} — ${safeText(selected.reason, 100)}** (${selected.status === 'pending' ? 'demande en attente' : selected.startAt <= Date.now() ? 'absence en cours' : 'absence à venir'}).`, components: cancellationComponents(w), allowedMentions: { parse: [] } });
    return true;
  }
  if (interaction.isButton() && interaction.customId === 'absence:cancel-confirm') {
    const w = cancellationWizardByMessage.get(interaction.message?.id);
    if (!w || w.ownerId !== interaction.user.id || interaction.channelId !== config.absenceRequestChannelId || !w.absenceId) {
      await interaction.reply({ content: 'Ce formulaire a expiré ou ne t’appartient pas.', ephemeral: true }); return true;
    }
    cancellationWizardByMessage.delete(interaction.message.id);
    await interaction.deferReply({ ephemeral: true });
    const absence = state.absences.find(a => a.id === w.absenceId && a.userId === interaction.user.id && ['pending', 'approved'].includes(a.status) && a.endAt > Date.now());
    if (!absence) return interaction.editReply('Cette absence n’est plus disponible à la suppression.');
    if (absenceCancellationInFlight.has(absence.id)) return interaction.editReply('Le retrait de cette absence est déjà en cours.');
    absenceCancellationInFlight.add(absence.id);
    const previous = { status: absence.status, cancelledBy: absence.cancelledBy, cancelledAt: absence.cancelledAt, reviewSyncPending: absence.reviewSyncPending };
    absence.status = 'cancelled'; absence.cancelledBy = interaction.user.id; absence.cancelledAt = Date.now(); absence.reviewSyncPending = true;
    try { saveState(); }
    catch (error) {
      Object.assign(absence, previous);
      console.error('Sauvegarde de l’annulation impossible :', error);
      absenceCancellationInFlight.delete(absence.id);
      return interaction.editReply('L’annulation n’a pas pu être enregistrée. Réessaie.');
    }
    try { await postReview(absence); delete absence.reviewSyncPending; saveState(); }
    catch (error) { console.error('Absence annulée mais synchronisation du message de validation en attente :', error); }
    absenceCancellationInFlight.delete(absence.id);
    await refreshBoard();
    return interaction.editReply('Ton absence a été retirée.');
  }
  return false;
}
async function decideAbsence(interaction, absence, decision, refusalReason = null) {
  if (absence.status !== 'pending') return interaction.reply({ content: 'Cette demande a déjà été traitée.', ephemeral: true });
  if (absenceCancellationInFlight.has(absence.id)) return interaction.reply({ content: 'Une autre action est déjà en cours pour cette demande.', ephemeral: true });
  absenceCancellationInFlight.add(absence.id);
  try {
  await interaction.deferReply({ ephemeral: true });
  if (absence.status !== 'pending') return interaction.editReply('Cette demande a déjà été traitée ou annulée.');
  const previous = { status: absence.status, decidedBy: absence.decidedBy, decidedAt: absence.decidedAt, decisionReason: absence.decisionReason };
  absence.status = decision;
  absence.decidedBy = interaction.user.id;
  absence.decidedAt = Date.now();
  if (refusalReason) absence.decisionReason = refusalReason.trim();
  try { saveState(); }
  catch (error) {
    Object.assign(absence, previous);
    console.error('Enregistrement de la décision impossible :', error);
    return interaction.editReply('La décision n’a pas pu être enregistrée. Réessaie.');
  }
  try { await postReview(absence); }
  catch (error) { console.error('La décision est enregistrée, mais le message de validation n’a pas pu être actualisé :', error); }
  if (decision === 'rejected') {
    const user = await client.users.fetch(absence.userId).catch(() => null);
    if (user) await user.send({ embeds: [new EmbedBuilder().setColor(0xe74c3c).setTitle('Demande d’absence refusée')
      .setDescription(`Ta demande du ${displayDate(absence.startAt)} au ${displayDate(absence.endAt)} a été refusée.\n**Motif :** ${safeText(refusalReason)}`)
      .setFooter({ text: `Décision par ${interaction.user.tag}` }).setTimestamp()], allowedMentions: { parse: [] } }).catch(() => null);
  }
  await interaction.editReply(decision === 'approved' ? 'Absence acceptée.' : 'Absence refusée. Un message privé a été envoyé si la personne accepte les MP.');
  if (decision === 'approved') await refreshBoard();
  } finally { absenceCancellationInFlight.delete(absence.id); }
}

const wizardByMessage = new Map();
const wizardByNonce = new Map();
const DAY_MS = 86_400_000;
const tierNames = { warn1: 'Warn 1', warn2: 'Warn 2', suspension3Days: 'Mise à pied — 3 jours' };
const tierRoleId = type => config.sanctionRoles[type];
const tierDurationMs = type => sanctionDurations[type] * DAY_MS;
const activeFor = (userId, type, now = Date.now()) => state.sanctions.filter(s => s.userId === userId && s.type === type && s.status === 'active' && s.expiresAt > now);
function sanctionPanelEmbed() {
  return new EmbedBuilder().setColor(0xc0392b).setTitle('Panneau des sanctions')
    .setDescription('Utilise **Créer une sanction** pour attribuer une sanction, **Enlever une sanction** pour retirer un niveau, **Modifier le motif** pour corriger une raison, ou **Voir les sanctions** pour consulter les motifs et détails. Les actions sont consignées dans le journal.')
    .setFooter({ text: 'Les rôles de sanction expirent automatiquement, y compris après un redémarrage.' });
}
function sanctionPanelRow() {
  return new ActionRowBuilder().addComponents(
    new ButtonBuilder().setCustomId('sanction:open').setLabel('Créer une sanction').setStyle(ButtonStyle.Danger),
    new ButtonBuilder().setCustomId('sanction:open-suspension').setLabel('Mise à pied 3 jours').setStyle(ButtonStyle.Danger),
    new ButtonBuilder().setCustomId('sanction:remove').setLabel('Enlever une sanction').setStyle(ButtonStyle.Secondary),
    new ButtonBuilder().setCustomId('sanction:edit-reason').setLabel('Modifier le motif').setStyle(ButtonStyle.Secondary),
    new ButtonBuilder().setCustomId('sanction:view').setLabel('Voir les sanctions').setStyle(ButtonStyle.Secondary)
  );
}
function sanctionWorkflowDescription(w) {
  if (w.kind === 'revoke') return `**Personne :** ${w.targetUserId ? `<@${w.targetUserId}>` : 'à choisir'}\n**Sanction à retirer :** ${w.type ? tierNames[w.type] : 'à choisir'}`;
  return `**Personne :** ${w.targetUserId ? `<@${w.targetUserId}>` : 'à choisir'}\n**Sanction qui sera appliquée :** ${w.type ? tierNames[w.type] : w.targetUserId ? 'aucune disponible' : 'déterminée automatiquement après le choix de la personne'}\n**Rôles à mentionner :** ${w.mentionRoleIds.length ? w.mentionRoleIds.map(id => `<@&${id}>`).join(' ') : 'aucun'}`;
}
function eligibleTiers(member) {
  if (!member) return [];
  const now = Date.now();
  if (state.sanctions.some(s => s.userId === member.id && s.type === 'suspension3Days' && s.status === 'active' && s.expiresAt > now)) return [];
  const hasWarn1 = activeFor(member.id, 'warn1', now).length > 0;
  const hasWarn2 = activeFor(member.id, 'warn2', now).length > 0;
  if (hasWarn1 && hasWarn2) return ['suspension3Days'];
  if (hasWarn1) return ['warn2'];
  return ['warn1'];
}
function revocableTiers(member) {
  if (!member) return [];
  const now = Date.now();
  return ['warn1', 'warn2', 'suspension3Days'].filter(type =>
    state.sanctions.some(s => s.userId === member.id && s.type === type && s.status === 'active' && s.expiresAt > now)
  );
}
function activeSanctionFor(userId, type) {
  return state.sanctions.filter(s => s.userId === userId && s.type === type && s.status === 'active' && s.expiresAt > Date.now())
    .sort((a, b) => b.issuedAt - a.issuedAt)[0];
}
function revokeWizardComponents(w) {
  const userSelect = new UserSelectMenuBuilder().setCustomId('sanction:target').setPlaceholder('1. Choisir la personne').setMinValues(1).setMaxValues(1);
  if (w.targetUserId) userSelect.setDefaultUsers(w.targetUserId);
  const options = w.allowedTiers?.length
    ? w.allowedTiers.map(type => {
      const sanction = activeSanctionFor(w.targetUserId, type);
      const reason = safeText(sanction?.reason || 'Motif non renseigné', 100);
      return new StringSelectMenuOptionBuilder().setLabel(tierNames[type]).setDescription(reason || 'Motif non renseigné').setValue(type).setDefault(w.type === type);
    })
    : [new StringSelectMenuOptionBuilder().setLabel('Aucune sanction active').setValue('none')];
  const tierSelect = new StringSelectMenuBuilder().setCustomId('sanction:tier').setPlaceholder('2. Choisir la sanction à retirer').setMinValues(1).setMaxValues(1).addOptions(options);
  return [
    new ActionRowBuilder().addComponents(userSelect),
    new ActionRowBuilder().addComponents(tierSelect),
    new ActionRowBuilder().addComponents(new ButtonBuilder().setCustomId('sanction:remove-confirm').setLabel('Confirmer le retrait').setStyle(ButtonStyle.Danger).setDisabled(!w.targetUserId || !w.type))
  ];
}
function wizardComponents(w) {
  const userSelect = new UserSelectMenuBuilder().setCustomId('sanction:target').setPlaceholder('Choisir la personne').setMinValues(1).setMaxValues(1);
  if (w.targetUserId) userSelect.setDefaultUsers(w.targetUserId);
  return [
    new ActionRowBuilder().addComponents(userSelect),
    new ActionRowBuilder().addComponents(new ButtonBuilder().setCustomId('sanction:continue').setLabel('Continuer vers le motif').setStyle(ButtonStyle.Primary).setDisabled(!w.targetUserId || !w.type))
  ];
}
function activeSanctionsForUser(userId) {
  const now = Date.now();
  return state.sanctions.filter(s => s.userId === userId && s.status === 'active' && s.expiresAt > now)
    .sort((a, b) => a.issuedAt - b.issuedAt);
}
function sanctionsByStatusForUser(userId, status) {
  const now = Date.now();
  return state.sanctions.filter(s => s.userId === userId && (status === 'active'
    ? s.status === 'active' && s.expiresAt > now
    : s.status === 'revoked'))
    .sort((a, b) => b.issuedAt - a.issuedAt);
}
function sanctionHistoryComponents(w) {
  const userSelect = new UserSelectMenuBuilder().setCustomId('sanction:target').setPlaceholder('1. Choisir la personne').setMinValues(1).setMaxValues(1);
  if (w.targetUserId) userSelect.setDefaultUsers(w.targetUserId);
  const makeOptions = (sanctions, page, selectedId) => {
    const pageCount = Math.max(1, Math.ceil(sanctions.length / 25));
    const visible = sanctions.slice(page * 25, (page + 1) * 25);
    return visible.length ? visible.map(s => new StringSelectMenuOptionBuilder()
      .setLabel(`${tierNames[s.type]} — ${displayDate(s.issuedAt)}`.slice(0, 100))
      .setDescription(safeText(s.reason || 'Motif non renseigné', 100))
      .setValue(s.id).setDefault(s.id === selectedId))
      : [new StringSelectMenuOptionBuilder().setLabel('Aucune sanction').setValue('none')];
  };
  const makePager = (kind, sanctions, page) => {
    const pageCount = Math.max(1, Math.ceil(sanctions.length / 25));
    return new ActionRowBuilder().addComponents(
      new ButtonBuilder().setCustomId(`sanction:history-page:${kind}:prev`).setLabel('Précédent').setStyle(ButtonStyle.Secondary).setDisabled(page <= 0),
      new ButtonBuilder().setCustomId(`sanction:history-page:${kind}:next`).setLabel('Suivant').setStyle(ButtonStyle.Secondary).setDisabled(page >= pageCount - 1),
      new ButtonBuilder().setCustomId(`sanction:history-page:${kind}:label`).setLabel(`Page ${page + 1}/${pageCount}`).setStyle(ButtonStyle.Secondary).setDisabled(true)
    );
  };
  const active = w.activeSanctions || [], revoked = w.revokedSanctions || [];
  const activePage = Math.min(w.activePage || 0, Math.max(0, Math.ceil(active.length / 25) - 1));
  const revokedPage = Math.min(w.revokedPage || 0, Math.max(0, Math.ceil(revoked.length / 25) - 1));
  w.activePage = activePage; w.revokedPage = revokedPage;
  return [
    new ActionRowBuilder().addComponents(userSelect),
    new ActionRowBuilder().addComponents(new StringSelectMenuBuilder().setCustomId('sanction:history-active').setPlaceholder('Sanctions actives — choisir pour les détails').setMinValues(1).setMaxValues(1).addOptions(makeOptions(active, activePage, w.selectedActiveId))),
    makePager('active', active, activePage),
    new ActionRowBuilder().addComponents(new StringSelectMenuBuilder().setCustomId('sanction:history-revoked').setPlaceholder('Sanctions révoquées — choisir pour les détails').setMinValues(1).setMaxValues(1).addOptions(makeOptions(revoked, revokedPage, w.selectedRevokedId))),
    makePager('revoked', revoked, revokedPage)
  ];
}
function sanctionHistoryDetailEmbed(sanction) {
  const active = sanction.status === 'active' && sanction.expiresAt > Date.now();
  const statusLabel = active ? 'Active' : 'Révoquée manuellement';
  const fields = [
    { name: 'Personne', value: `<@${sanction.userId}> (ID ${sanction.userId})`, inline: false },
    { name: 'État', value: statusLabel, inline: true },
    { name: 'Motif actuel', value: safeText(sanction.reason || 'Motif non renseigné', 1000), inline: false },
    { name: 'Appliquée le', value: displayDate(sanction.issuedAt), inline: true },
    { name: 'Expire le', value: displayDate(sanction.expiresAt), inline: true },
    { name: 'Appliquée par', value: `<@${sanction.moderatorId}> (ID ${sanction.moderatorId})`, inline: false }
  ];
  if (sanction.previousReason) fields.push({ name: 'Ancien motif', value: safeText(sanction.previousReason, 1000), inline: false });
  if (sanction.reasonChangedAt) fields.push({ name: 'Motif modifié le / par', value: `${displayDate(sanction.reasonChangedAt)} — <@${sanction.reasonChangedBy}> (ID ${sanction.reasonChangedBy})`, inline: false });
  if (sanction.status === 'revoked') {
    fields.push({ name: 'Révoquée le', value: displayDate(sanction.revokedAt || sanction.issuedAt), inline: true });
    if (sanction.revokedBy) fields.push({ name: 'Révoquée par', value: `<@${sanction.revokedBy}> (ID ${sanction.revokedBy})`, inline: true });
    if (sanction.revocationCascadeFrom) fields.push({ name: 'Retrait déclencheur', value: tierNames[sanction.revocationCascadeFrom] || sanction.revocationCascadeFrom, inline: true });
  }
  if (sanction.mentionRoleIds?.length) fields.push({ name: 'Rôles mentionnés à l’application', value: sanction.mentionRoleIds.map(id => `<@&${id}>`).join(' '), inline: false });
  return new EmbedBuilder().setColor(active ? 0xe74c3c : 0x95a5a6)
    .setTitle(`Détails — ${tierNames[sanction.type] || 'Sanction'}`)
    .addFields(fields).setFooter({ text: `Sanction ${sanction.id}` }).setTimestamp(sanction.issuedAt);
}
function reasonEditComponents(w) {
  const userSelect = new UserSelectMenuBuilder().setCustomId('sanction:target').setPlaceholder('1. Choisir la personne').setMinValues(1).setMaxValues(1);
  if (w.targetUserId) userSelect.setDefaultUsers(w.targetUserId);
  const sanctions = (w.sanctions || []).slice(0, 25);
  const options = sanctions.length ? sanctions.map(s => new StringSelectMenuOptionBuilder()
    .setLabel(`${tierNames[s.type]} — ${displayDate(s.issuedAt)}`.slice(0, 100))
    .setDescription(safeText(s.reason || 'Motif non renseigné', 100))
    .setValue(s.id).setDefault(w.sanctionId === s.id))
    : [new StringSelectMenuOptionBuilder().setLabel(w.targetUserId ? 'Aucune sanction active' : 'Choisis d’abord une personne').setValue('none')];
  return [
    new ActionRowBuilder().addComponents(userSelect),
    new ActionRowBuilder().addComponents(new StringSelectMenuBuilder().setCustomId('sanction:reason-edit-select').setPlaceholder('2. Choisir une sanction').setMinValues(1).setMaxValues(1).addOptions(options)),
    new ActionRowBuilder().addComponents(new ButtonBuilder().setCustomId('sanction:reason-edit-continue').setLabel('Modifier le motif').setStyle(ButtonStyle.Primary).setDisabled(!w.targetUserId || !w.sanctionId))
  ];
}
function sanctionMentionComponents(w) {
  const roles = new RoleSelectMenuBuilder().setCustomId('sanction:mentions').setPlaceholder('Sélectionner jusqu’à 5 rôles à mentionner').setMinValues(0).setMaxValues(5);
  if (w.mentionRoleIds.length) roles.setDefaultRoles(w.mentionRoleIds);
  return [
    new ActionRowBuilder().addComponents(roles),
    new ActionRowBuilder().addComponents(new ButtonBuilder().setCustomId('sanction:apply').setLabel('Appliquer la sanction').setStyle(ButtonStyle.Danger))
  ];
}
function workflowFrom(interaction) {
  const w = wizardByMessage.get(interaction.message?.id);
  return w && w.ownerId === interaction.user.id && interaction.channelId === config.sanctionPanelChannelId ? w : null;
}
async function openSanctionWizard(interaction, quickSuspension = false) {
  const w = { kind: 'issue', ownerId: interaction.user.id, guildId, targetUserId: null, type: quickSuspension ? 'suspension3Days' : null, allowedTiers: [], quickSuspension, targetSelectionRevision: 0, mentionRoleIds: [] };
  const response = await interaction.reply({ content: sanctionWorkflowDescription(w), components: wizardComponents(w), ephemeral: true, withResponse: true, allowedMentions: { parse: [] } });
  const message = response.resource?.message;
  if (!message) throw new Error('Impossible de récupérer la réponse éphémère du formulaire de sanction.');
  wizardByMessage.set(message.id, w);
  const timer = setTimeout(() => wizardByMessage.delete(message.id), 15 * 60_000); timer.unref?.();
}
async function openRevokeWizard(interaction) {
  const w = { kind: 'revoke', ownerId: interaction.user.id, guildId, targetUserId: null, type: null, allowedTiers: [] };
  const response = await interaction.reply({ content: sanctionWorkflowDescription(w), components: revokeWizardComponents(w), ephemeral: true, withResponse: true, allowedMentions: { parse: [] } });
  const message = response.resource?.message;
  if (!message) throw new Error('Impossible de récupérer la réponse éphémère du formulaire de retrait de sanction.');
  wizardByMessage.set(message.id, w);
  const timer = setTimeout(() => wizardByMessage.delete(message.id), 15 * 60_000); timer.unref?.();
}
async function openSanctionHistoryWizard(interaction) {
  const w = { kind: 'history', ownerId: interaction.user.id, guildId, targetUserId: null, activeSanctions: [], revokedSanctions: [], targetSelectionRevision: 0 };
  const response = await interaction.reply({ content: 'Choisis une personne pour consulter ses sanctions actives et celles retirées manuellement. Les sanctions expirées ont été supprimées de la base et ne figurent plus ici. Utilise les menus séparés et les boutons de page pour parcourir l’historique.', components: sanctionHistoryComponents(w), ephemeral: true, withResponse: true, allowedMentions: { parse: [] } });
  const message = response.resource?.message;
  if (!message) throw new Error('Impossible de récupérer la réponse éphémère de consultation des sanctions.');
  wizardByMessage.set(message.id, w);
  const timer = setTimeout(() => wizardByMessage.delete(message.id), 15 * 60_000); timer.unref?.();
}
async function openReasonEditWizard(interaction) {
  const w = { kind: 'reason-edit', ownerId: interaction.user.id, guildId, targetUserId: null, sanctions: [], sanctionId: null, targetSelectionRevision: 0 };
  const response = await interaction.reply({ content: '**Modifier le motif d’une sanction**\nChoisis la personne concernée, puis sélectionne une de ses sanctions actives.', components: reasonEditComponents(w), ephemeral: true, withResponse: true, allowedMentions: { parse: [] } });
  const message = response.resource?.message;
  if (!message) throw new Error('Impossible de récupérer la réponse éphémère de modification du motif.');
  wizardByMessage.set(message.id, w);
  const timer = setTimeout(() => wizardByMessage.delete(message.id), 15 * 60_000); timer.unref?.();
}
async function refreshWizard(interaction, w) {
  const content = `${sanctionWorkflowDescription(w)}${w.notice ? `\n⚠️ ${w.notice}` : ''}${w.reason ? `\n**Motif :** ${safeText(w.reason, 300)}` : ''}`;
  const payload = { content, components: w.reason ? sanctionMentionComponents(w) : wizardComponents(w), allowedMentions: { parse: [] } };
  if (interaction.deferred) await interaction.editReply(payload);
  else await interaction.update(payload);
}
function createSanctionReasonModal(nonce) {
  return new ModalBuilder().setCustomId(`sanction:reason:${nonce}`).setTitle('Motif de la sanction').addComponents(
    new ActionRowBuilder().addComponents(new TextInputBuilder().setCustomId('reason').setLabel('Motif détaillé').setStyle(TextInputStyle.Paragraph).setMaxLength(800).setRequired(true))
  );
}
async function handleSanctionInteraction(interaction) {
  if (interaction.isButton() && ['sanction:open', 'sanction:open-suspension'].includes(interaction.customId)) {
    if (interaction.guildId !== guildId || interaction.channelId !== config.sanctionPanelChannelId) {
      await interaction.reply({ content: 'Utilise le panneau du salon de sanctions configuré.', ephemeral: true }); return true;
    }
    await openSanctionWizard(interaction, interaction.customId === 'sanction:open-suspension'); return true;
  }
  if (interaction.isButton() && interaction.customId === 'sanction:remove') {
    if (interaction.guildId !== guildId || interaction.channelId !== config.sanctionPanelChannelId) {
      await interaction.reply({ content: 'Utilise le panneau du salon de sanctions configuré.', ephemeral: true }); return true;
    }
    await openRevokeWizard(interaction); return true;
  }
  if (interaction.isButton() && interaction.customId === 'sanction:view') {
    if (interaction.guildId !== guildId || interaction.channelId !== config.sanctionPanelChannelId) {
      await interaction.reply({ content: 'Utilise le panneau du salon de sanctions configuré.', ephemeral: true }); return true;
    }
    await openSanctionHistoryWizard(interaction); return true;
  }
  if (interaction.isButton() && interaction.customId === 'sanction:edit-reason') {
    if (interaction.guildId !== guildId || interaction.channelId !== config.sanctionPanelChannelId) {
      await interaction.reply({ content: 'Utilise le panneau du salon de sanctions configuré.', ephemeral: true }); return true;
    }
    await openReasonEditWizard(interaction); return true;
  }
  if (interaction.isUserSelectMenu() && interaction.customId === 'sanction:target') {
    const w = workflowFrom(interaction); if (!w) { await interaction.reply({ content: 'Ce formulaire a expiré ou ne t’appartient pas.', ephemeral: true }); return true; }
    await interaction.deferUpdate();
    const revision = w.targetSelectionRevision = (w.targetSelectionRevision || 0) + 1;
    const targetId = interaction.values[0];
    if (state.sanctions.some(s => s.userId === targetId && s.status === 'active' && s.expiresAt <= Date.now())) await reconcileSanctions();
    const member = await interaction.guild.members.fetch({ user: targetId, force: true }).catch(() => null);
    if (revision !== w.targetSelectionRevision) return true;
    if (!member) {
      const components = w.kind === 'revoke' ? revokeWizardComponents(w) : w.kind === 'reason-edit' ? reasonEditComponents(w) : w.kind === 'history' ? sanctionHistoryComponents(w) : wizardComponents(w);
      await interaction.editReply({ content: 'Cette personne n’est plus membre du serveur.', components }); return true;
    }
    w.targetUserId = member.id;
    if (w.kind === 'history') {
      w.activeSanctions = sanctionsByStatusForUser(member.id, 'active');
      w.revokedSanctions = sanctionsByStatusForUser(member.id, 'revoked');
      w.activePage = 0; w.revokedPage = 0; w.selectedActiveId = null; w.selectedRevokedId = null;
      const note = `**<@${member.id}>** — actives : ${w.activeSanctions.length} ; retirées manuellement : ${w.revokedSanctions.length}. Les sanctions expirées ne sont pas conservées en base.`;
      await interaction.editReply({ content: note, embeds: [], components: sanctionHistoryComponents(w), allowedMentions: { parse: [] } });
      return true;
    }
    if (w.kind === 'reason-edit') {
      w.sanctions = activeSanctionsForUser(member.id);
      if (!w.sanctions.some(s => s.id === w.sanctionId)) w.sanctionId = null;
      const note = w.sanctions.length ? 'Choisis la sanction dont tu veux modifier le motif.' : 'Cette personne n’a aucune sanction active à modifier.';
      await interaction.editReply({ content: `**Personne :** <@${member.id}>\n${note}`, components: reasonEditComponents(w), allowedMentions: { parse: [] } });
      return true;
    }
    if (w.kind === 'revoke') {
      w.allowedTiers = revocableTiers(member);
      if (!w.allowedTiers.includes(w.type)) w.type = null;
      const note = w.allowedTiers.length ? '' : '\nAucune sanction active à retirer pour cette personne.';
      await interaction.editReply({ content: `${sanctionWorkflowDescription(w)}${note}`, components: revokeWizardComponents(w), allowedMentions: { parse: [] } });
      return true;
    }
    w.allowedTiers = eligibleTiers(member);
    if (w.quickSuspension) {
      const existingSuspension = activeFor(member.id, 'suspension3Days').sort((a, b) => a.expiresAt - b.expiresAt)[0];
      w.allowedTiers = existingSuspension ? [] : ['suspension3Days'];
    }
    w.type = w.allowedTiers[0] || null;
    w.notice = null;
    if (!w.type) {
      const existingSuspension = activeFor(member.id, 'suspension3Days').sort((a, b) => a.expiresAt - b.expiresAt)[0];
      if (existingSuspension) w.notice = `Une mise à pied est déjà active jusqu’au ${displayDate(existingSuspension.expiresAt)}. Les sanctions enregistrées font foi, même si un rôle n’est plus visible.`;
      else w.notice = 'Aucune nouvelle sanction n’est disponible pour cette personne.';
    }
    await refreshWizard(interaction, w); return true;
  }
  if (interaction.isStringSelectMenu() && ['sanction:history-active', 'sanction:history-revoked'].includes(interaction.customId)) {
    const w = workflowFrom(interaction);
    if (!w || w.kind !== 'history' || !w.targetUserId) { await interaction.reply({ content: 'Cette consultation a expiré ou ne t’appartient pas.', ephemeral: true }); return true; }
    const category = interaction.customId.endsWith('active') ? 'active' : 'revoked';
    if (interaction.values[0] === 'none') {
      await interaction.update({ content: `Aucune sanction ${category === 'active' ? 'active' : 'retirée manuellement'} enregistrée pour cette personne.`, embeds: [], components: sanctionHistoryComponents(w), allowedMentions: { parse: [] } });
      return true;
    }
    const sanction = sanctionsByStatusForUser(w.targetUserId, category).find(s => s.id === interaction.values[0]);
    if (!sanction) {
      w.activeSanctions = sanctionsByStatusForUser(w.targetUserId, 'active');
      w.revokedSanctions = sanctionsByStatusForUser(w.targetUserId, 'revoked');
      await interaction.update({ content: 'Cette sanction n’est plus disponible dans cette catégorie. Les sélecteurs ont été actualisés.', embeds: [], components: sanctionHistoryComponents(w), allowedMentions: { parse: [] } });
      return true;
    }
    if (category === 'active') w.selectedActiveId = sanction.id;
    else w.selectedRevokedId = sanction.id;
    const activeCount = sanctionsByStatusForUser(w.targetUserId, 'active').length;
    const revokedCount = sanctionsByStatusForUser(w.targetUserId, 'revoked').length;
    await interaction.update({ content: `Sanctions de <@${w.targetUserId}> — actives : **${activeCount}** ; retirées manuellement : **${revokedCount}**.`, embeds: [sanctionHistoryDetailEmbed(sanction)], components: sanctionHistoryComponents(w), allowedMentions: { parse: [] } });
    return true;
  }
  if (interaction.isButton() && interaction.customId.startsWith('sanction:history-page:')) {
    const w = workflowFrom(interaction);
    if (!w || w.kind !== 'history' || !w.targetUserId) { await interaction.reply({ content: 'Cette consultation a expiré ou ne t’appartient pas.', ephemeral: true }); return true; }
    const [, , category, direction] = interaction.customId.split(':');
    if (!['active', 'revoked'].includes(category) || !['prev', 'next'].includes(direction)) return true;
    const sanctions = sanctionsByStatusForUser(w.targetUserId, category);
    const pageKey = category === 'active' ? 'activePage' : 'revokedPage';
    const selectionKey = category === 'active' ? 'selectedActiveId' : 'selectedRevokedId';
    const pageCount = Math.max(1, Math.ceil(sanctions.length / 25));
    w[pageKey] = Math.max(0, Math.min(pageCount - 1, (w[pageKey] || 0) + (direction === 'next' ? 1 : -1)));
    w[selectionKey] = null;
    await interaction.update({ content: `Sanctions de <@${w.targetUserId}> — page mise à jour${sanctions.length > 25 ? ` (${pageCount} pages dans cette catégorie)` : ''}.`, embeds: [], components: sanctionHistoryComponents(w), allowedMentions: { parse: [] } });
    return true;
  }
  if (interaction.isStringSelectMenu() && interaction.customId === 'sanction:reason-edit-select') {
    const w = workflowFrom(interaction);
    if (!w || w.kind !== 'reason-edit') { await interaction.reply({ content: 'Ce formulaire a expiré ou ne t’appartient pas.', ephemeral: true }); return true; }
    const sanction = activeSanctionsForUser(w.targetUserId).find(s => s.id === interaction.values[0]);
    if (!sanction) { await interaction.update({ content: 'Cette sanction n’est plus active. Choisis de nouveau la personne.', components: reasonEditComponents({ ...w, targetUserId: null, sanctions: [], sanctionId: null }) }); wizardByMessage.set(interaction.message.id, { ...w, targetUserId: null, sanctions: [], sanctionId: null }); return true; }
    w.sanctions = activeSanctionsForUser(w.targetUserId);
    w.sanctionId = sanction.id;
    await interaction.update({ content: `**Personne :** <@${w.targetUserId}>\\n**Sanction :** ${tierNames[sanction.type]}\\n**Motif actuel :** ${safeText(sanction.reason, 800)}\\nConfirme pour saisir un nouveau motif.`, components: reasonEditComponents(w), allowedMentions: { parse: [] } });
    return true;
  }
  if (interaction.isButton() && interaction.customId === 'sanction:reason-edit-continue') {
    const w = workflowFrom(interaction);
    const sanction = w?.kind === 'reason-edit' ? activeSanctionsForUser(w.targetUserId).find(s => s.id === w.sanctionId) : null;
    if (!w || !sanction) { await interaction.reply({ content: 'Cette sanction n’est plus active. Recommence le parcours.', ephemeral: true }); return true; }
    const nonce = randomUUID();
    wizardByNonce.set(nonce, { ...w, oldReason: sanction.reason, sanctionId: sanction.id });
    wizardByMessage.delete(interaction.message.id);
    const modal = new ModalBuilder().setCustomId(`sanction:edit-reason:${nonce}`).setTitle('Modifier le motif').addComponents(
      new ActionRowBuilder().addComponents(new TextInputBuilder().setCustomId('reason').setLabel('Nouveau motif détaillé').setStyle(TextInputStyle.Paragraph).setMaxLength(800).setRequired(true).setValue(sanction.reason.slice(0, 800)))
    );
    await interaction.showModal(modal); return true;
  }
  if (interaction.isStringSelectMenu() && interaction.customId === 'sanction:tier') {
    const w = workflowFrom(interaction); if (!w) { await interaction.reply({ content: 'Ce formulaire a expiré ou ne t’appartient pas.', ephemeral: true }); return true; }
    await interaction.deferUpdate();
    const member = w.targetUserId ? await interaction.guild.members.fetch({ user: w.targetUserId, force: true }).catch(() => null) : null;
    w.allowedTiers = w.kind === 'revoke' ? revocableTiers(member) : eligibleTiers(member);
    if (w.quickSuspension) w.allowedTiers = w.allowedTiers.filter(type => type === 'suspension3Days');
    if (!w.allowedTiers.includes(interaction.values[0])) {
      w.type = w.quickSuspension && w.allowedTiers.includes('suspension3Days') ? 'suspension3Days' : null;
      const text = w.kind === 'revoke' ? '⚠️ Cette sanction n’est plus active.' : '⚠️ Cette sanction n’est pas disponible : la séquence de rôles requise n’est pas active.';
      await interaction.editReply({ content: `${sanctionWorkflowDescription(w)}\n${text}`, components: w.kind === 'revoke' ? revokeWizardComponents(w) : wizardComponents(w), allowedMentions: { parse: [] } }); return true;
    }
    w.type = interaction.values[0];
    if (w.kind === 'revoke') {
      const rank = { warn1: 1, warn2: 2, suspension3Days: 3 }[w.type];
      const cascade = rank === 1 ? 'Warn 1 sera retiré ; Warn 2 deviendra Warn 1 et la mise à pied deviendra Warn 2.' : rank === 2 ? 'Warn 2 sera retiré ; la mise à pied deviendra Warn 2.' : 'Seule la mise à pied sera retirée.';
      await interaction.editReply({ content: `${sanctionWorkflowDescription(w)}\n⚠️ ${cascade}`, components: revokeWizardComponents(w), allowedMentions: { parse: [] } });
    }
    else await refreshWizard(interaction, w);
    return true;
  }
  if (interaction.isRoleSelectMenu() && interaction.customId === 'sanction:mentions') {
    const w = workflowFrom(interaction); if (!w) { await interaction.reply({ content: 'Ce formulaire a expiré ou ne t’appartient pas.', ephemeral: true }); return true; }
    w.mentionRoleIds = interaction.values.slice(0, 5); await refreshWizard(interaction, w); return true;
  }
  if (interaction.isButton() && interaction.customId === 'sanction:remove-confirm') {
    const w = workflowFrom(interaction);
    if (!w || w.kind !== 'revoke' || !w.targetUserId || !w.type) { await interaction.reply({ content: 'Choisis une personne et une sanction active à retirer.', ephemeral: true }); return true; }
    wizardByMessage.delete(interaction.message.id);
    await interaction.deferReply({ ephemeral: true });
    const member = await interaction.guild.members.fetch({ user: w.targetUserId, force: true }).catch(() => null);
    if (!member || !revocableTiers(member).includes(w.type)) {
      await interaction.editReply('Cette sanction n’est plus active ou la personne n’est plus sur le serveur.'); return true;
    }
    await revokeSanction(interaction, member, w.type); return true;
  }
  if (interaction.isButton() && interaction.customId === 'sanction:apply') {
    const w = workflowFrom(interaction);
    if (!w || !w.reason) { await interaction.reply({ content: 'Ce formulaire a expiré ou ne t’appartient pas.', ephemeral: true }); return true; }
    wizardByMessage.delete(interaction.message.id);
    await interaction.deferReply({ ephemeral: true });
    await issueSanction(interaction, w, w.reason); return true;
  }
  if (interaction.isButton() && interaction.customId === 'sanction:continue') {
    const w = workflowFrom(interaction); if (!w) { await interaction.reply({ content: 'Ce formulaire a expiré ou ne t’appartient pas.', ephemeral: true }); return true; }
    if (!w.targetUserId || !w.type || !w.allowedTiers.includes(w.type)) {
      if (!w.allowedTiers.includes(w.type)) w.type = null;
      await interaction.update({ content: `${sanctionWorkflowDescription(w)}\n⚠️ Sélectionne une sanction autorisée pour la personne.`, components: wizardComponents(w), allowedMentions: { parse: [] } }); return true;
    }
    const nonce = randomUUID(); wizardByNonce.set(nonce, w); wizardByMessage.delete(interaction.message.id);
    const timer = setTimeout(() => wizardByNonce.delete(nonce), 15 * 60_000); timer.unref?.();
    await interaction.showModal(createSanctionReasonModal(nonce)); return true;
  }
  if (interaction.isModalSubmit() && interaction.customId.startsWith('sanction:edit-reason:')) {
    const nonce = interaction.customId.slice('sanction:edit-reason:'.length);
    const w = wizardByNonce.get(nonce);
    if (!w || w.kind !== 'reason-edit' || w.ownerId !== interaction.user.id || interaction.guildId !== guildId || interaction.channelId !== config.sanctionPanelChannelId) {
      await interaction.reply({ content: 'Ce formulaire a expiré ou ne t’appartient pas.', ephemeral: true }); return true;
    }
    const sanction = activeSanctionsForUser(w.targetUserId).find(s => s.id === w.sanctionId);
    const newReason = interaction.fields.getTextInputValue('reason').trim();
    if (!sanction) { wizardByNonce.delete(nonce); await interaction.reply({ content: 'Cette sanction n’est plus active ; son motif n’a pas été modifié.', ephemeral: true }); return true; }
    if (!newReason) { await interaction.reply({ content: 'Le nouveau motif ne peut pas être vide.', ephemeral: true }); return true; }
    if (newReason === sanction.reason) { wizardByNonce.delete(nonce); await interaction.reply({ content: 'Le motif est identique à l’actuel ; aucune modification effectuée.', ephemeral: true }); return true; }
    await interaction.deferReply({ ephemeral: true });
    const previous = { reason: sanction.reason, previousReason: sanction.previousReason, reasonChangedAt: sanction.reasonChangedAt, reasonChangedBy: sanction.reasonChangedBy, reasonChangeLogPending: sanction.reasonChangeLogPending };
    sanction.previousReason = sanction.reason;
    sanction.reason = newReason;
    sanction.reasonChangedAt = Date.now();
    sanction.reasonChangedBy = interaction.user.id;
    sanction.reasonChangeLogPending = true;
    try { saveState(); }
    catch (error) {
      Object.assign(sanction, previous);
      console.error('Sauvegarde du nouveau motif impossible :', error);
      await interaction.editReply('Le nouveau motif n’a pas pu être enregistré. Aucune modification effectuée.'); return true;
    }
    wizardByNonce.delete(nonce);
    await flushSanctionLogs();
    await interaction.editReply('Le motif a été modifié et un message a été envoyé au salon des logs.');
    return true;
  }
  if (interaction.isModalSubmit() && interaction.customId.startsWith('sanction:reason:')) {
    const nonce = interaction.customId.slice('sanction:reason:'.length); const w = wizardByNonce.get(nonce);
    if (!w || w.ownerId !== interaction.user.id || interaction.guildId !== guildId || interaction.channelId !== config.sanctionPanelChannelId) {
      await interaction.reply({ content: 'Ce formulaire a expiré ou ne t’appartient pas.', ephemeral: true }); return true;
    }
    wizardByNonce.delete(nonce);
    const reason = interaction.fields.getTextInputValue('reason').trim();
    if (!reason) { await interaction.reply({ content: 'Le motif ne peut pas être vide.', ephemeral: true }); return true; }
    w.reason = reason;
    const response = await interaction.reply({ content: `${sanctionWorkflowDescription(w)}\n**Motif :** ${safeText(reason, 300)}\nChoisis jusqu’à cinq rôles à mentionner dans le journal, puis valide.`, components: sanctionMentionComponents(w), ephemeral: true, withResponse: true, allowedMentions: { parse: [] } });
    const message = response.resource?.message;
    if (!message) throw new Error('Impossible de récupérer la réponse éphémère du formulaire des rôles à mentionner.');
    wizardByMessage.set(message.id, w);
    const timer = setTimeout(() => wizardByMessage.delete(message.id), 15 * 60_000); timer.unref?.();
    return true;
  }
  return false;
}
const sanctionIssueInFlight = new Set();
async function issueSanction(interaction, w, reason) {
  const key = `${w.targetUserId}:${w.type}`;
  if (sanctionIssueInFlight.has(key)) return interaction.editReply('Une sanction de ce niveau est déjà en cours de traitement.');
  sanctionIssueInFlight.add(key);
  try { return await applySanction(interaction, w, reason); }
  finally { sanctionIssueInFlight.delete(key); }
}
const sanctionRanks = { warn1: 1, warn2: 2, suspension3Days: 3 };
const sanctionRemovalInFlight = new Set();
async function revokeSanction(interaction, member, type) {
  if (sanctionRemovalInFlight.has(member.id)) return interaction.editReply('Un retrait de sanction est déjà en cours pour cette personne.');
  sanctionRemovalInFlight.add(member.id);
  try {
    const rank = sanctionRanks[type];
    const impacted = state.sanctions.filter(s => s.userId === member.id && s.status === 'active' && sanctionRanks[s.type] >= rank);
    if (!impacted.length) return interaction.editReply('Aucune sanction active de ce niveau ou supérieure n’a été trouvée.');
    const now = Date.now();
    const snapshots = state.sanctions.filter(s => s.userId === member.id && s.status === 'active').map(s => ({ sanction: s, data: { ...s } }));
    const rankTypes = ['warn1', 'warn2', 'suspension3Days'];
    for (const sanction of impacted) {
      if (sanction.type === type) {
        if (sanction.type === 'suspension3Days') {
          sanction.permissionNoticePending = config.salon_ping && config.role_ping && sanction.roleApplied ? 'restore' : null;
          sanction.permissionNoticeRolesSynced = false;
          sanction.watchedRoleRestorePending = Boolean(config.watchedRoleId && sanction.watchedRoleWasPresent);
        }
        sanction.status = 'revoked';
        sanction.revokedBy = interaction.user.id;
        sanction.revokedAt = now;
        sanction.revocationCascadeFrom = type;
        sanction.revocationLogPending = true;
        sanction.removalRolesSynced = false;
        if (!sanction.roleApplied) sanction.createdLogPending = false;
      } else {
        const previousType = sanction.type;
        if (previousType === 'suspension3Days') {
          sanction.permissionNoticePending = config.salon_ping && config.role_ping && sanction.roleApplied ? 'restore' : null;
          sanction.permissionNoticeRolesSynced = false;
          sanction.watchedRoleRestorePending = Boolean(config.watchedRoleId && sanction.watchedRoleWasPresent);
        }
        sanction.type = rankTypes[sanctionRanks[previousType] - 2];
        sanction.typeBeforePromotion = previousType;
        sanction.promotedAt = now;
        sanction.promotedByRemoval = type;
        if (sanction.type === 'warn1') sanction.parentWarn1Id = null;
        else if (sanction.type === 'warn2') {
          const warn1 = state.sanctions.find(s => s.userId === member.id && s.status === 'active' && s.type === 'warn1' && s !== sanction);
          sanction.parentWarn1Id = warn1?.id || null;
        }
      }
    }
    try { saveState(); }
    catch (error) {
      for (const { sanction, data } of snapshots) { for (const key of Object.keys(sanction)) delete sanction[key]; Object.assign(sanction, data); }
      console.error('Enregistrement du retrait de sanction impossible :', error);
      return interaction.editReply('Le retrait n’a pas pu être enregistré. Aucune modification n’a été appliquée.');
    }
    await reconcileSanctions();
    const removedTypes = Object.keys(sanctionRanks).filter(t => sanctionRanks[t] >= rank);
    const stillPresent = removedTypes.filter(t => member.roles.cache.has(tierRoleId(t)) && !state.sanctions.some(s => s.userId === member.id && s.type === t && s.status === 'active'));
    if (stillPresent.length) return interaction.editReply('Le retrait est sauvegardé, mais un ou plusieurs rôles n’ont pas pu être enlevés. Le bot réessaiera automatiquement ; vérifie sa permission Gérer les rôles et la hiérarchie.');
    const cascadeText = rank === 1 ? 'Warn 1 retiré. Le Warn 2 est devenu Warn 1 et la mise à pied est devenue Warn 2 ; motifs et échéances conservés.' : rank === 2 ? 'Warn 2 retiré. La mise à pied est devenue Warn 2 ; motif et échéance conservés.' : 'Mise à pied retirée.';
    return interaction.editReply(cascadeText);
  } finally { sanctionRemovalInFlight.delete(member.id); }
}
async function applySanction(interaction, w, reason) {
  const guild = interaction.guild;
  if (state.sanctions.some(s => s.userId === w.targetUserId && s.status === 'active' && s.expiresAt <= Date.now())) await reconcileSanctions();
  const member = await guild.members.fetch({ user: w.targetUserId, force: true }).catch(() => null);
  const activeSuspension = member ? activeFor(member.id, 'suspension3Days').length > 0 : false;
  const allowed = w.quickSuspension
    ? (activeSuspension ? [] : ['suspension3Days'])
    : eligibleTiers(member);
  if (!member || !allowed.includes(w.type)) return interaction.editReply('Impossible : la personne a déjà une mise à pied active ou ne remplit plus les conditions requises.');
  if (state.sanctions.some(s => s.userId === member.id && s.type === w.type && s.status === 'active' && !s.roleApplied)) {
    return interaction.editReply('Une sanction de ce niveau est déjà en cours d’application pour cette personne.');
  }
  let expiresAt = Date.now() + tierDurationMs(w.type);
  let parentWarn1Id = null;
  if (w.type === 'warn2') {
    const priorWarn1 = activeFor(member.id, 'warn1').sort((a, b) => b.expiresAt - a.expiresAt)[0];
    if (!priorWarn1) return interaction.editReply('Warn 2 exige un Warn 1 encore actif dans le registre des sanctions.');
    parentWarn1Id = priorWarn1.id; expiresAt = priorWarn1.expiresAt + tierDurationMs('warn2');
  }
  if (w.type === 'suspension3Days') {
    if (!w.quickSuspension && (!activeFor(member.id, 'warn1').length || !activeFor(member.id, 'warn2').length)) return interaction.editReply('Dans le parcours normal, la mise à pied exige Warn 1 et Warn 2 encore actifs.');
    expiresAt = Date.now() + tierDurationMs('suspension3Days');
  }
  const sanction = {
    id: randomUUID(), userId: member.id, moderatorId: interaction.user.id, type: w.type, reason,
    targetUsername: member.user.username, targetDisplayName: member.displayName,
    mentionRoleIds: w.mentionRoleIds.slice(0, 5), issuedAt: Date.now(), expiresAt, status: 'active',
    parentWarn1Id, roleApplied: false, createdLogPending: true, expiryLogPending: false,
    watchedRoleWasPresent: w.type === 'suspension3Days' && Boolean(config.watchedRoleId && member.roles.cache.has(config.watchedRoleId)),
    watchedRoleRemoved: false, watchedRoleRestorePending: false,
    permissionNoticePending: w.type === 'suspension3Days' && config.salon_ping && config.role_ping ? 'remove' : null
  };
  state.sanctions.push(sanction);
  try { saveState(); }
  catch (error) { state.sanctions = state.sanctions.filter(s => s.id !== sanction.id); console.error('Sauvegarde de sanction impossible:', error); return interaction.editReply('La sanction n’a pas pu être enregistrée. Rien n’a été appliqué.'); }
  try {
    await member.roles.add(tierRoleId(w.type), `Sanction ${tierNames[w.type]} par ${interaction.user.tag}: ${reason.slice(0, 300)}`);
  } catch (error) {
    console.error('Attribution immédiate du rôle impossible; la sanction persistée sera retentée automatiquement:', error);
    return interaction.editReply('La sanction est sauvegardée et le bot réessaiera automatiquement d’attribuer le rôle. Vérifie aussi sa permission Gérer les rôles et la hiérarchie des rôles.');
  }
  sanction.roleApplied = true;
  if (w.type === 'suspension3Days' && config.watchedRoleId && sanction.watchedRoleWasPresent) {
    try {
      if (member.roles.cache.has(config.watchedRoleId)) await member.roles.remove(config.watchedRoleId, 'Retrait du rôle surveillé pendant une mise à pied de trois jours');
      sanction.watchedRoleRemoved = true;
    } catch (error) { console.error('Mise à pied appliquée, mais le rôle surveillé n’a pas pu être retiré immédiatement; nouvelle tentative automatique prévue:', error.message); }
  }
  try { saveState(); } catch (error) { console.error('Le rôle a été appliqué mais son état n’a pas pu être réécrit; il sera vérifié au prochain cycle.', error); }
  await flushSanctionLogs();
  return interaction.editReply(`${tierNames[w.type]} appliqué à <@${member.id}> jusqu’au ${displayDate(expiresAt)}.`);
}
function sanctionLogEmbed(sanction, mode = 'created') {
  const expired = mode === 'expired', cleared = mode === 'cleared', revoked = mode === 'revoked', reasonChanged = mode === 'reason_changed';
  const title = reasonChanged ? `Motif modifié — ${tierNames[sanction.type]}` : expired ? `Sanction expirée — ${tierNames[sanction.type]}` : cleared ? 'Sanction retirée — fin de mise à pied' : revoked ? `Sanction retirée — ${tierNames[sanction.type]}` : `Sanction appliquée — ${tierNames[sanction.type]}`;
  const eventTime = reasonChanged ? (sanction.reasonChangedAt || Date.now()) : expired ? sanction.expiresAt : cleared ? (sanction.clearedAt || Date.now()) : revoked ? (sanction.revokedAt || Date.now()) : sanction.issuedAt;
  const dateLabel = reasonChanged ? 'Motif modifié le' : expired ? 'Expirée le' : cleared || revoked ? 'Retirée le' : 'Expire le';
  const staffId = reasonChanged ? sanction.reasonChangedBy : revoked ? sanction.revokedBy : sanction.moderatorId;
  const staffLabel = reasonChanged ? 'Motif modifié par' : revoked ? 'Retrait effectué par' : 'Membre du staff';
  const reasonChangeDetails = reasonChanged ? `\n**Ancien motif :** ${safeText(sanction.previousReason, 800)}\n**Nouveau motif :** ${safeText(sanction.reason, 800)}` : '';
  const cascade = revoked ? `\n**Action :** retrait de ${tierNames[sanction.revocationCascadeFrom] || 'la sanction'} ; les sanctions supérieures actives ont été rétrogradées d’un rang en conservant leur motif.` : '';
  return new EmbedBuilder().setColor(expired || cleared || revoked ? 0x95a5a6 : 0xe74c3c).setTitle(title)
    .setDescription(`**Personne :** <@${sanction.userId}>\n**${staffLabel} :** <@${staffId}>${reasonChanged ? reasonChangeDetails : `\n**Motif :** ${safeText(sanction.reason, 800)}`}\n**${dateLabel} :** ${displayDate(expired || cleared || revoked || reasonChanged ? eventTime : sanction.expiresAt)}${sanction.type === 'suspension3Days' && (expired || cleared) ? '\nLes rôles Warn 1 et Warn 2 ont aussi été retirés.' : ''}${expired && sanction.promotedSanctionId ? '\nLe Warn 1 a expiré ; le Warn 2 suivant devient Warn 1 et son compte à rebours commence maintenant.' : ''}${cascade}`)
    .setFooter({ text: `Sanction ${sanction.id}` }).setTimestamp(eventTime);
}
async function sendSanctionLog(sanction, mode) {
  const channel = await fetchTextChannel(config.sanctionLogChannelId);
  const content = [`<@${sanction.userId}>`, ...(mode === 'created' ? (sanction.mentionRoleIds || []).map(id => `<@&${id}>`) : [])].join(' ');
  await channel.send({ content, embeds: [sanctionLogEmbed(sanction, mode)], allowedMentions: {
    parse: [], users: [sanction.userId], roles: mode === 'created' ? sanction.mentionRoleIds || [] : []
  } });
}
async function sendSuspensionPermissionNotice(sanction, action) {
  if (!config.salon_ping || !config.role_ping) return;
  const channel = await fetchTextChannel(config.salon_ping);
  const guild = client.guilds.cache.get(guildId);
  const member = await guild?.members.fetch({ user: sanction.userId, force: true }).catch(() => null);
  const displayName = safeText(member?.displayName || sanction.targetDisplayName || 'Nom indisponible', 100);
  const username = safeText(member?.user?.username || sanction.targetUsername || sanction.userId, 100);
  const instruction = action === 'remove' ? 'retirer' : 'remettre';
  const content = `<@&${config.role_ping}> Merci de ${instruction} les permissions de <@${sanction.userId}> — **${displayName}** (@${username}).`;
  await channel.send({ content, allowedMentions: { parse: [], roles: [config.role_ping], users: [sanction.userId] } });
}
let sanctionLogFlushRunning = false;
async function flushSanctionLogs() {
  if (sanctionLogFlushRunning) return;
  sanctionLogFlushRunning = true;
  try {
  for (const sanction of state.sanctions) {
    if (sanction.createdLogPending && sanction.roleApplied) {
      try { await sendSanctionLog(sanction, 'created'); sanction.createdLogPending = false; saveState(); }
      catch (error) { console.error(`Journal de sanction ${sanction.id} indisponible (réessai automatique):`, error.message); }
    }
    if (sanction.expiryLogPending && sanction.expiryRolesSynced) {
      try { await sendSanctionLog(sanction, sanction.status === 'cleared' ? 'cleared' : 'expired'); sanction.expiryLogPending = false; saveState(); }
      catch (error) { console.error(`Journal d’expiration ${sanction.id} indisponible (réessai automatique):`, error.message); }
    }
    if (sanction.revocationLogPending && sanction.removalRolesSynced) {
      try { await sendSanctionLog(sanction, 'revoked'); sanction.revocationLogPending = false; saveState(); }
      catch (error) { console.error(`Journal de retrait ${sanction.id} indisponible (réessai automatique):`, error.message); }
    }
    if (sanction.reasonChangeLogPending) {
      try { await sendSanctionLog(sanction, 'reason_changed'); sanction.reasonChangeLogPending = false; saveState(); }
      catch (error) { console.error(`Journal de modification du motif ${sanction.id} indisponible (réessai automatique):`, error.message); }
    }
    if (sanction.permissionNoticePending && config.salon_ping && config.role_ping &&
        (sanction.permissionNoticePending === 'remove' ? sanction.roleApplied : sanction.permissionNoticeRolesSynced)) {
      const pendingAction = sanction.permissionNoticePending;
      try { await sendSuspensionPermissionNotice(sanction, pendingAction); sanction.permissionNoticePending = null; saveState(); }
      catch (error) { sanction.permissionNoticePending = pendingAction; console.error(`Notification de permissions pour ${sanction.id} indisponible (réessai automatique):`, error.message); }
    }
  }
  const before = state.sanctions.length;
  state.sanctions = state.sanctions.filter(s => !(['expired', 'cleared'].includes(s.status) && !s.expiryLogPending && !s.permissionNoticePending && !s.watchedRoleRestorePending));
  if (state.sanctions.length !== before) saveState();
  } finally { sanctionLogFlushRunning = false; }
}
let sanctionReconcilePromise = null;
let sanctionReconcileRequested = false;
function reconcileSanctions() {
  if (sanctionReconcilePromise) {
    sanctionReconcileRequested = true;
    return sanctionReconcilePromise;
  }
  sanctionReconcilePromise = (async () => {
    do {
      sanctionReconcileRequested = false;
      await reconcileSanctionsPass();
    } while (sanctionReconcileRequested);
  })().finally(() => { sanctionReconcilePromise = null; });
  return sanctionReconcilePromise;
}
async function reconcileSanctionsPass() {
  const now = Date.now(); let changed = false;
  const users = [...new Set(state.sanctions.filter(s => s.status === 'active').map(s => s.userId))];
  for (const userId of users) {
    const suspensions = state.sanctions.filter(s => s.userId === userId && s.type === 'suspension3Days' && s.status === 'active');
    if (suspensions.length) {
      const pending = suspensions.filter(s => s.expiresAt <= now);
      if (pending.length === suspensions.length) {
        for (const suspension of pending) {
          suspension.permissionNoticePending = config.salon_ping && config.role_ping && suspension.roleApplied ? 'restore' : null;
          suspension.permissionNoticeRolesSynced = false;
          suspension.watchedRoleRestorePending = Boolean(config.watchedRoleId && suspension.watchedRoleWasPresent);
          suspension.status = 'expired'; suspension.expiryLogPending = true; suspension.expiryRolesSynced = false;
          if (!suspension.roleApplied) suspension.createdLogPending = false;
        }
        for (const warning of state.sanctions.filter(s => s.userId === userId && ['warn1', 'warn2'].includes(s.type) && s.status === 'active')) {
          warning.status = 'cleared'; warning.expiryLogPending = true; warning.expiryRolesSynced = false; warning.clearedAt = now;
        }
        changed = true;
      }
    } else {
      const expiredWarn1s = state.sanctions.filter(s => s.userId === userId && s.type === 'warn1' && s.status === 'active' && s.expiresAt <= now);
      for (const warn1 of expiredWarn1s) {
        warn1.status = 'expired'; warn1.expiryLogPending = true; warn1.expiryRolesSynced = false;
        if (!warn1.roleApplied) warn1.createdLogPending = false;
        const nextWarn = state.sanctions.filter(s => s.userId === userId && s.type === 'warn2' && s.status === 'active' && s.expiresAt > now)
          .sort((a, b) => a.expiresAt - b.expiresAt)[0];
        if (nextWarn) {
          nextWarn.type = 'warn1';
          nextWarn.typeBeforePromotion = 'warn2';
          nextWarn.promotedAt = now;
          nextWarn.promotionReason = 'warn1_expired';
          nextWarn.parentWarn1Id = null;
          warn1.promotedSanctionId = nextWarn.id;
        }
        changed = true;
      }
      for (const sanction of state.sanctions.filter(s => s.userId === userId && ['warn1', 'warn2'].includes(s.type) && s.status === 'active' && s.expiresAt <= now)) {
        sanction.status = 'expired'; sanction.expiryLogPending = true; sanction.expiryRolesSynced = false;
        if (!sanction.roleApplied) sanction.createdLogPending = false;
        changed = true;
      }
    }
  }
  if (changed) saveState();
  const affectedUsers = [...new Set(state.sanctions.filter(s => s.status === 'active' || (s.expiryLogPending && !s.expiryRolesSynced) || (s.revocationLogPending && !s.removalRolesSynced) || s.watchedRoleRestorePending).map(s => s.userId))];
  for (const userId of affectedUsers) {
    const member = await client.guilds.cache.get(guildId)?.members.fetch({ user: userId, force: true }).catch(() => null);
    if (!member) {
      for (const sanction of state.sanctions.filter(s => s.userId === userId && s.expiryLogPending && !s.expiryRolesSynced)) {
        sanction.expiryRolesSynced = true; changed = true;
      }
      for (const sanction of state.sanctions.filter(s => s.userId === userId && s.revocationLogPending && !s.removalRolesSynced)) {
        sanction.removalRolesSynced = true; changed = true;
      }
      for (const sanction of state.sanctions.filter(s => s.userId === userId && s.permissionNoticePending === 'restore' && !s.permissionNoticeRolesSynced)) {
        sanction.permissionNoticeRolesSynced = true; changed = true;
      }
      continue;
    }
    const active = state.sanctions.filter(s => s.userId === userId && s.status === 'active');
    for (const sanction of active) {
      const rolePresent = member.roles.cache.has(tierRoleId(sanction.type));
      if (state.autoRestoreSanctionRoles === false && sanction.roleApplied && !rolePresent && !sanction.roleRestoreSuppressed) { sanction.roleRestoreSuppressed = true; changed = true; }
      else if (rolePresent && sanction.roleRestoreSuppressed) { delete sanction.roleRestoreSuppressed; changed = true; }
    }
    const hasSuspension = active.some(s => s.type === 'suspension3Days');
    const desired = new Set(); let roleSyncSucceeded = true;
    for (const type of ['warn1', 'warn2']) if (active.some(s => s.type === type && (hasSuspension || s.expiresAt > Date.now()) && (!s.roleRestoreSuppressed || !s.roleApplied))) desired.add(tierRoleId(type));
    if (hasSuspension && active.some(s => s.type === 'suspension3Days' && (!s.roleRestoreSuppressed || !s.roleApplied))) desired.add(tierRoleId('suspension3Days'));
    for (const type of ['warn1', 'warn2', 'suspension3Days']) {
      const roleId = tierRoleId(type); const present = member.roles.cache.has(roleId); const want = desired.has(roleId);
      try {
        if (want && !present) {
          await member.roles.add(roleId, 'Réconciliation automatique des sanctions persistées');
          for (const sanction of active.filter(s => s.type === type && !s.roleApplied)) { sanction.roleApplied = true; changed = true; }
        } else if (!want && present) await member.roles.remove(roleId, 'Expiration/réconciliation automatique des sanctions');
      } catch (error) { roleSyncSucceeded = false; console.error(`Rôle ${roleId} non synchronisé pour ${userId}:`, error.message); }
    }
    if (roleSyncSucceeded) {
      for (const sanction of state.sanctions.filter(s => s.userId === userId && s.expiryLogPending && !s.expiryRolesSynced)) {
        sanction.expiryRolesSynced = true; changed = true;
      }
      for (const sanction of state.sanctions.filter(s => s.userId === userId && s.revocationLogPending && !s.removalRolesSynced)) {
        sanction.removalRolesSynced = true; changed = true;
      }
      for (const sanction of state.sanctions.filter(s => s.userId === userId && s.permissionNoticePending === 'restore' && !s.permissionNoticeRolesSynced)) {
        sanction.permissionNoticeRolesSynced = true; changed = true;
      }
    }
    for (const sanction of active) {
      if (!sanction.roleApplied && member.roles.cache.has(tierRoleId(sanction.type))) { sanction.roleApplied = true; changed = true; }
      if (sanction.type === 'suspension3Days' && config.watchedRoleId) {
        if (sanction.watchedRoleWasPresent === undefined) { sanction.watchedRoleWasPresent = member.roles.cache.has(config.watchedRoleId); changed = true; }
        if (sanction.watchedRoleWasPresent && !sanction.watchedRoleRemoved) {
          try {
            if (member.roles.cache.has(config.watchedRoleId)) await member.roles.remove(config.watchedRoleId, 'Retrait du rôle surveillé pendant une mise à pied de trois jours');
            sanction.watchedRoleRemoved = true; changed = true;
          } catch (error) { console.error(`Retrait du rôle surveillé impossible pendant la mise à pied de ${userId}:`, error.message); }
        }
      }
    }
    const activeSuspensionStillRunning = state.sanctions.some(s => s.userId === userId && s.type === 'suspension3Days' && s.status === 'active' && s.expiresAt > Date.now());
    if (!activeSuspensionStillRunning) {
      for (const sanction of state.sanctions.filter(s => s.userId === userId && s.watchedRoleRestorePending)) {
        try {
          if (config.watchedRoleId && !member.roles.cache.has(config.watchedRoleId)) {
            await member.roles.add(config.watchedRoleId, 'Rétablissement du rôle surveillé après une mise à pied');
          }
          sanction.watchedRoleRestorePending = false; changed = true;
        } catch (error) { console.error(`Rétablissement du rôle surveillé impossible pour ${userId}:`, error.message); }
      }
    }
  }
  if (changed) saveState();
  await flushSanctionLogs();
}
let roleWatchCheckRunning = false;
async function checkWatchedRoleMembership(fetchMembers = false) {
  if (!config.watchedRoleId || roleWatchCheckRunning) return;
  roleWatchCheckRunning = true;
  try {
    const guild = client.guilds.cache.get(guildId) || await client.guilds.fetch(guildId);
    if (fetchMembers) await guild.members.fetch();
    const role = guild.roles.cache.get(config.watchedRoleId) || await guild.roles.fetch(config.watchedRoleId).catch(() => null);
    if (!role) throw new Error(`Le rôle surveillé ${config.watchedRoleId} est introuvable.`);
    const currentUserIds = [...role.members.keys()];
    const currentSet = new Set(currentUserIds);
    if (roleWatchState.watchedRoleId !== config.watchedRoleId || roleWatchState.snapshotUserIds === null) {
      if (roleWatchState.watchedRoleId !== config.watchedRoleId) roleWatchState.pendingRemovalUserIds = [];
      roleWatchState.watchedRoleId = config.watchedRoleId;
      roleWatchState.snapshotUserIds = currentUserIds;
      saveRoleWatchState();
      console.log(`Suivi du rôle ${config.watchedRoleId} initialisé (${currentUserIds.length} membre(s)).`);
      return;
    }
    const previousSet = new Set(roleWatchState.snapshotUserIds);
    roleWatchState.pendingRemovalUserIds = [...new Set([
      ...roleWatchState.pendingRemovalUserIds,
      ...[...previousSet].filter(userId => !currentSet.has(userId))
    ])];
    roleWatchState.snapshotUserIds = currentUserIds;
    saveRoleWatchState();

    const guildMemberIds = new Set(guild.members.cache.keys());
    for (const userId of [...roleWatchState.pendingRemovalUserIds]) {
      if (currentSet.has(userId)) {
        roleWatchState.pendingRemovalUserIds = roleWatchState.pendingRemovalUserIds.filter(id => id !== userId);
        saveRoleWatchState();
        continue;
      }
      const activeSuspension = state.sanctions.some(s => s.userId === userId && s.type === 'suspension3Days' && s.status === 'active' && s.expiresAt > Date.now());
      const restoringSuspensionRole = state.sanctions.some(s => s.userId === userId && s.watchedRoleRestorePending);
      if (activeSuspension || restoringSuspensionRole) continue;
      let member = null;
      if (guildMemberIds.has(userId)) member = guild.members.cache.get(userId);
      else {
        try { member = await guild.members.fetch({ user: userId, force: true }); }
        catch (error) {
          if (error.code !== 10007) { console.error(`Récupération du membre ${userId} pour le nettoyage des Warn impossible:`, error.message); continue; }
        }
      }
      try {
        if (member) {
          const warningRoleIds = ['warn1', 'warn2'].map(tierRoleId).filter(id => member.roles.cache.has(id));
          if (warningRoleIds.length) await member.roles.remove(warningRoleIds, 'Retrait des avertissements après perte du rôle surveillé');
        }
        const previousSanctions = state.sanctions;
        const remainingSanctions = previousSanctions.filter(s => !(s.userId === userId && ['warn1', 'warn2'].includes(s.type)));
        if (remainingSanctions.length !== previousSanctions.length) {
          state.sanctions = remainingSanctions;
          try { saveState(); }
          catch (error) { state.sanctions = previousSanctions; throw error; }
        }
        roleWatchState.pendingRemovalUserIds = roleWatchState.pendingRemovalUserIds.filter(id => id !== userId);
        saveRoleWatchState();
        console.log(`Warn et rôles Warn 1/2 supprimés pour ${userId} après perte du rôle surveillé.`);
      } catch (error) { console.error(`Nettoyage des Warn pour ${userId} impossible (nouvel essai à la prochaine minute):`, error.message); }
    }
  } catch (error) { console.error('Vérification du rôle surveillé impossible:', error.message); }
  finally { roleWatchCheckRunning = false; }
}
let roleWatchEventTimer = null;
client.on('guildMemberUpdate', (oldMember, newMember) => {
  if (!config.watchedRoleId || newMember.guild.id !== guildId ||
      oldMember.roles.cache.has(config.watchedRoleId) === newMember.roles.cache.has(config.watchedRoleId)) return;
  if (roleWatchEventTimer) clearTimeout(roleWatchEventTimer);
  roleWatchEventTimer = setTimeout(() => {
    roleWatchEventTimer = null;
    void checkWatchedRoleMembership();
  }, 500);
  roleWatchEventTimer.unref?.();
});
async function ensureSanctionPanel() {
  try { await ensureMessage(config.sanctionPanelChannelId, 'sanctionPanelMessageId', { embeds: [sanctionPanelEmbed()], components: [sanctionPanelRow()] }); }
  catch (error) { console.error('Panneau des sanctions impossible :', error.message); }
}
const panelChecksInFlight = new Set();
async function checkPersistentPanel(channelId, stateKey, payload, label) {
  if (panelChecksInFlight.has(stateKey)) return;
  panelChecksInFlight.add(stateKey);
  try {
    const channel = await fetchTextChannel(channelId);
    const message = state[stateKey] ? await channel.messages.fetch(state[stateKey]).catch(() => null) : null;
    if (!message || message.author.id !== client.user.id) {
      await ensureMessage(channelId, stateKey, payload);
      return;
    }
    const expectedButtonIds = payload.components?.flatMap(row => row.components || []).map(component => component.customId || component.data?.custom_id) || [];
    const hasButtons = expectedButtonIds.every(id => message.components.some(row => row.components.some(component => component.customId === id)));
    if (!message.embeds.length || !hasButtons) await message.edit(payload);
  } catch (error) { console.error(`Vérification du panneau ${label} impossible :`, error.message); }
  finally { panelChecksInFlight.delete(stateKey); }
}
async function checkSanctionPanel() {
  await checkPersistentPanel(config.sanctionPanelChannelId, 'sanctionPanelMessageId', { embeds: [sanctionPanelEmbed()], components: [sanctionPanelRow()] }, 'sanctions');
}
async function checkRequestPanel() {
  await checkPersistentPanel(config.absenceRequestChannelId, 'requestPanelMessageId', { embeds: [createPanelEmbed()], components: [createPanelRow()] }, 'demandes d’absence');
}
const unauthorizedGuildLeavesInFlight = new Set();
async function leaveUnauthorizedGuild(guild) {
  if (!guild || guild.id === guildId || unauthorizedGuildLeavesInFlight.has(guild.id)) return;
  unauthorizedGuildLeavesInFlight.add(guild.id);
  try {
    await guild.leave();
    console.log(`Serveur Discord non autorisé quitté : ${guild.id}`);
  } catch (error) { console.error(`Impossible de quitter le serveur Discord non autorisé ${guild.id} :`, error.message); }
  finally { unauthorizedGuildLeavesInFlight.delete(guild.id); }
}
client.on('guildCreate', guild => { void leaveUnauthorizedGuild(guild); });
async function handleWarnCleanupCommand(interaction) {
  if (!interaction.isChatInputCommand() || interaction.commandName !== WARN_CLEANUP_COMMAND_NAME) return false;
  if (interaction.guildId !== guildId) {
    await interaction.reply({ content: 'Cette commande est disponible uniquement sur le serveur configuré.', ephemeral: true }); return true;
  }
  if (interaction.user.id !== '1239641924407660604') {
    await interaction.reply({ content: 'Tu n’es pas autorisé à lancer ce nettoyage.', ephemeral: true }); return true;
  }
  if (!config.watchedRoleId) {
    await interaction.reply({ content: 'Configure d’abord `watchedRoleId` dans `config.json`.', ephemeral: true }); return true;
  }
  await interaction.deferReply({ ephemeral: true });
  try {
    const guild = await client.guilds.fetch(guildId);
    const watchedRole = await guild.roles.fetch(config.watchedRoleId).catch(() => null);
    if (!watchedRole) { await interaction.editReply('Le rôle indiqué par `watchedRoleId` est introuvable. Aucun nettoyage effectué.'); return true; }
    const [warnRoles, suspensionRole] = await Promise.all([
      Promise.all(['warn1', 'warn2'].map(type => guild.roles.fetch(tierRoleId(type)).catch(() => null))),
      guild.roles.fetch(tierRoleId('suspension3Days')).catch(() => null)
    ]);
    if (warnRoles.some(role => !role) || !suspensionRole) { await interaction.editReply('Un rôle Warn 1, Warn 2 ou mise à pied est introuvable. Aucun nettoyage effectué.'); return true; }
    const candidates = new Set();
    for (const role of warnRoles) for (const [userId] of role.members) candidates.add(userId);
    for (const sanction of state.sanctions) if (['warn1', 'warn2'].includes(sanction.type)) candidates.add(sanction.userId);

    let cleaned = 0, skippedSuspension = 0, skippedWatchedRole = 0, failed = 0;
    const previousSanctions = state.sanctions;
    const sanctionsToRemove = new Set();
    for (const userId of candidates) {
      const member = guild.members.cache.get(userId);
      if (watchedRole.members.has(userId) || member?.roles.cache.has(config.watchedRoleId)) { skippedWatchedRole++; continue; }
      const hasSuspension = state.sanctions.some(s => s.userId === userId && s.type === 'suspension3Days' && s.status === 'active' && s.expiresAt > Date.now()) ||
        suspensionRole.members.has(userId) || Boolean(member?.roles.cache.has(tierRoleId('suspension3Days')));
      if (hasSuspension) { skippedSuspension++; continue; }
      try {
        if (member) {
          const warningRoleIds = ['warn1', 'warn2'].map(tierRoleId).filter(roleId => member.roles.cache.has(roleId));
          if (warningRoleIds.length) await member.roles.remove(warningRoleIds, 'Nettoyage manuel des Warn : membre sans watchedRoleId');
        }
        for (const sanction of state.sanctions) if (sanction.userId === userId && ['warn1', 'warn2'].includes(sanction.type)) sanctionsToRemove.add(sanction.id);
        cleaned++;
      } catch (error) { failed++; console.error(`Nettoyage manuel des Warn pour ${userId} impossible:`, error.message); }
    }
    if (sanctionsToRemove.size) {
      state.sanctions = state.sanctions.filter(s => !sanctionsToRemove.has(s.id));
      try { saveState(); }
      catch (error) { state.sanctions = previousSanctions; throw error; }
    }
    await interaction.editReply(`Nettoyage terminé. Membres nettoyés : **${cleaned}** ; protégés par une mise à pied active : **${skippedSuspension}** ; déjà détenteurs de watchedRoleId : **${skippedWatchedRole}** ; erreurs : **${failed}**.`);
  } catch (error) {
    console.error('Commande de nettoyage des Warn échouée :', error);
    await interaction.editReply('Le nettoyage a échoué. Vérifie les permissions et la configuration du bot ; les modifications enregistrées ont été annulées si la sauvegarde a échoué.');
  }
  return true;
}
async function handleAutoRoleCommand(interaction) {
  if (!interaction.isChatInputCommand() || interaction.commandName !== AUTO_ROLE_COMMAND_NAME) return false;
  if (interaction.user.id !== '1239641924407660604') {
    await interaction.reply({ content: 'Tu n’es pas autorisé à modifier ce réglage.', ephemeral: true }); return true;
  }
  if (interaction.guildId !== guildId) {
    await interaction.reply({ content: 'Cette commande est disponible uniquement sur le serveur configuré.', ephemeral: true }); return true;
  }
  const previous = state.autoRestoreSanctionRoles;
  const requested = interaction.options.getBoolean('actif', true);
  if (!previous && requested) {
    try { await reconcileSanctions(); }
    catch (error) {
      console.error('Capture des rôles retirés pendant la désactivation impossible :', error);
      await interaction.reply({ content: 'Impossible de vérifier les rôles avant la réactivation. Le réglage reste désactivé ; réessaie dans un instant.', ephemeral: true });
      return true;
    }
  }
  state.autoRestoreSanctionRoles = requested;
  try { saveState(); }
  catch (error) {
    state.autoRestoreSanctionRoles = previous;
    console.error('Enregistrement du réglage de remise automatique impossible :', error);
    await interaction.reply({ content: 'Le réglage n’a pas pu être enregistré.', ephemeral: true }); return true;
  }
  await interaction.deferReply({ ephemeral: true });
  await reconcileSanctions().catch(error => console.error('Réconciliation après changement du réglage impossible :', error));
  await interaction.editReply(state.autoRestoreSanctionRoles
    ? 'La remise automatique des rôles de sanction est activée. Les rôles retirés pendant qu’elle était désactivée ne seront pas remis automatiquement.'
    : 'La remise automatique des rôles de sanction est désactivée. Les rôles retirés pendant cette période ne seront pas remis automatiquement.');
  return true;
}
client.once('ready', async () => {
  if (!config.salon_ping || !config.role_ping) console.warn('Notifications de retrait/rétablissement des permissions désactivées : renseignez salon_ping et role_ping dans config.json.');
  for (const guild of client.guilds.cache.values()) await leaveUnauthorizedGuild(guild);
  try { await ensureAutoRoleCommand(); console.log(`Commande /${AUTO_ROLE_COMMAND_NAME} enregistrée.`); }
  catch (error) { console.error('Enregistrement de la commande de remise automatique impossible :', error.message); }
  console.log(`Connecté en tant que ${client.user.tag} — serveur ${guildId}`);
  await ensureRequestPanel();
  await refreshBoard();
  await restorePendingReviews();
  await ensureSanctionPanel();
  await reconcileSanctions().catch(error => console.error('Réconciliation initiale des sanctions impossible :', error));
  if (config.watchedRoleId) await checkWatchedRoleMembership(true);
  setInterval(refreshBoard, 60_000);
  if (config.watchedRoleId) {
    const roleWatchTimer = setInterval(() => { void checkWatchedRoleMembership(); }, 60_000);
    roleWatchTimer.unref?.();
  }
  const panelTimer = setInterval(() => { checkRequestPanel(); checkSanctionPanel(); }, 60_000);
  panelTimer.unref?.();
  const sanctionTimer = setInterval(() => reconcileSanctions().catch(error => console.error('Réconciliation des sanctions impossible :', error)), 30_000);
  sanctionTimer.unref?.();
});
client.on('interactionCreate', async interaction => {
  try {
    if (await handleWarnCleanupCommand(interaction)) return;
    if (await handleAutoRoleCommand(interaction)) return;
    if (await handleSanctionInteraction(interaction)) return;
    if (interaction.guildId !== guildId) return;
    if (await handleAbsenceCancellation(interaction)) return;
    if (interaction.isButton() && interaction.customId === 'absence:create') {
      if (interaction.channelId !== config.absenceRequestChannelId) return interaction.reply({ content: 'Utilise le panneau de demande configuré.', ephemeral: true });
      return interaction.showModal(createRequestModal());
    }
    if (interaction.isModalSubmit() && interaction.customId === 'absence:submit') {
      if (interaction.channelId !== config.absenceRequestChannelId) return interaction.reply({ content: 'Cette demande ne peut pas être envoyée depuis ce salon.', ephemeral: true });
      return await submitAbsence(interaction);
    }
    if (interaction.isButton() && (interaction.customId.startsWith('absence:approve:') || interaction.customId.startsWith('absence:reject:'))) {
      if (interaction.channelId !== config.absenceReviewChannelId) return interaction.reply({ content: 'Cette action est réservée au salon de validation configuré.', ephemeral: true });
      const [, action, id] = interaction.customId.split(':');
      const absence = state.absences.find(a => a.id === id);
      if (!absence) return interaction.reply({ content: 'Demande introuvable.', ephemeral: true });
      if (action === 'reject') {
        const modal = new ModalBuilder().setCustomId(`absence:reject-reason:${id}`).setTitle('Motif du refus').addComponents(
          new ActionRowBuilder().addComponents(new TextInputBuilder().setCustomId('reason').setLabel('Raison communiquée à la personne').setStyle(TextInputStyle.Paragraph).setMaxLength(800).setRequired(true))
        );
        return interaction.showModal(modal);
      }
      return await decideAbsence(interaction, absence, 'approved');
    }
    if (interaction.isModalSubmit() && interaction.customId.startsWith('absence:reject-reason:')) {
      if (interaction.channelId !== config.absenceReviewChannelId) return interaction.reply({ content: 'Cette action est réservée au salon de validation configuré.', ephemeral: true });
      const id = interaction.customId.slice('absence:reject-reason:'.length);
      const absence = state.absences.find(a => a.id === id);
      if (!absence) return interaction.reply({ content: 'Demande introuvable.', ephemeral: true });
      const refusalReason = interaction.fields.getTextInputValue('reason').trim();
      if (!refusalReason) return interaction.reply({ content: 'Le motif du refus ne peut pas être vide.', ephemeral: true });
      return await decideAbsence(interaction, absence, 'rejected', refusalReason);
    }
  } catch (error) {
    console.error('Erreur de traitement d’interaction :', error);
    if (interaction.isRepliable() && interaction.deferred && !interaction.replied) await interaction.editReply('Une erreur est survenue. Vérifie le salon des logs ou contacte un administrateur.').catch(() => {});
    else if (interaction.isRepliable() && !interaction.replied) await interaction.reply({ content: 'Une erreur est survenue. Réessaie ou contacte un administrateur.', ephemeral: true }).catch(() => {});
  }
});
client.on('error', error => console.error('Discord client error:', error));
process.on('unhandledRejection', error => console.error('Erreur asynchrone:', error));
client.login(config.token);
