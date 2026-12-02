package dev.exceptionloader.flashfishing.economy;

import net.milkbowl.vault.economy.Economy;
import net.milkbowl.vault.economy.EconomyResponse;
import org.bukkit.Bukkit;
import org.bukkit.OfflinePlayer;
import org.bukkit.plugin.RegisteredServiceProvider;

import java.util.logging.Logger;

public final class VaultEconomy implements EconomyBridge {

    private final Logger logger;
    private volatile Economy economy;

    public VaultEconomy(Logger logger) {
        this.logger = logger;
    }

    // Das Economy-Plugin registriert sich oft erst nach uns, deshalb erst bei Bedarf nachschauen
    private Economy economy() {
        Economy current = economy;
        if (current == null) {
            RegisteredServiceProvider<Economy> provider = Bukkit.getServicesManager().getRegistration(Economy.class);
            if (provider != null) {
                current = provider.getProvider();
                economy = current;
                logger.info("Economy gefunden: " + current.getName());
            }
        }
        return current;
    }

    @Override
    public boolean available() {
        return economy() != null;
    }

    @Override
    public boolean deposit(OfflinePlayer player, double amount) {
        Economy current = economy();
        if (current == null || amount <= 0) {
            return false;
        }
        EconomyResponse response = current.depositPlayer(player, amount);
        if (!response.transactionSuccess()) {
            logger.warning("Auszahlung an " + player.getName() + " fehlgeschlagen: " + response.errorMessage);
            return false;
        }
        return true;
    }

    @Override
    public String format(double amount) {
        Economy current = economy();
        return current != null ? current.format(amount) : String.format("%.2f", amount);
    }
}
