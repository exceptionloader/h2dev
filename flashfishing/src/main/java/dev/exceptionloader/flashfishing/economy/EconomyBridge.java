package dev.exceptionloader.flashfishing.economy;

import org.bukkit.OfflinePlayer;

/**
 * Damit der Rest vom Plugin nicht direkt an Vault hängt. Ist Vault nicht installiert,
 * gibt es {@link #NONE} und Verkaufen ist eben aus.
 */
public interface EconomyBridge {

    boolean available();

    boolean deposit(OfflinePlayer player, double amount);

    String format(double amount);

    EconomyBridge NONE = new EconomyBridge() {
        @Override
        public boolean available() {
            return false;
        }

        @Override
        public boolean deposit(OfflinePlayer player, double amount) {
            return false;
        }

        @Override
        public String format(double amount) {
            return String.format("%.2f", amount);
        }
    };
}
