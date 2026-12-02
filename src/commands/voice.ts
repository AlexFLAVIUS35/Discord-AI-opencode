import {
  SlashCommandBuilder,
  ChatInputCommandInteraction,
  MessageFlags
} from 'discord.js';
import { removeOpenAIApiKey } from '../services/configStore.js';
import { isVoiceEnabled } from '../services/voiceService.js';
import type { Command } from './index.js';

export const voice: Command = {
  data: new SlashCommandBuilder()
    .setName('voice')
    .setDescription('Manage local Whisper voice message transcription')
    .addSubcommand(subcommand =>
      subcommand
        .setName('remove')
        .setDescription('Remove a legacy OpenAI transcription key'))
    .addSubcommand(subcommand =>
      subcommand
        .setName('status')
        .setDescription('Show local Whisper transcription status')) as SlashCommandBuilder,

  async execute(interaction: ChatInputCommandInteraction) {
    const subcommand = interaction.options.getSubcommand();

    if (subcommand === 'remove') {
      removeOpenAIApiKey();
      await interaction.reply({
        content: '✅ Legacy OpenAI transcription key removed. Local Whisper transcription is unaffected and does not require an API key.',
        flags: MessageFlags.Ephemeral,
      });
      return;
    }

    if (subcommand === 'status') {
      if (isVoiceEnabled()) {
        await interaction.reply({
          content: '🎙️ Voice Transcription: **Enabled**\n  Engine: local whisper.cpp\n  Model: multilingual tiny\n  Processing: inside this Modelence container\n  External speech API key: not required.',
          flags: MessageFlags.Ephemeral,
        });
        return;
      }

      await interaction.reply({
        content: '🎙️ Voice Transcription: **Unavailable**\n  The local whisper.cpp executable or model is missing from this deployment. Redeploy the latest container image to install it.',
        flags: MessageFlags.Ephemeral,
      });
    }
  }
};
