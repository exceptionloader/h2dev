package dev.exceptionloader.flashfishing.storage;

import com.zaxxer.hikari.HikariConfig;
import com.zaxxer.hikari.HikariDataSource;
import dev.exceptionloader.flashfishing.config.Settings;

import java.sql.Connection;
import java.sql.SQLException;
import java.sql.Statement;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.CompletionException;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;
import java.util.logging.Logger;

/**
 * Alle Datenbankzugriffe laufen nacheinander auf einem eigenen Thread. Damit blockiert nie ein
 * Region-Thread, und die Reihenfolge stimmt immer: ein Fang ist garantiert gespeichert,
 * bevor jemand versucht, ihn zu verkaufen.
 */
public final class Database {

    @FunctionalInterface
    public interface SqlCall<T> {
        T run(Connection connection) throws SQLException;
    }

    @FunctionalInterface
    public interface SqlTask {
        void run(Connection connection) throws SQLException;
    }

    @FunctionalInterface
    public interface Work {
        void run() throws SQLException;
    }

    private final HikariDataSource source;
    private final ExecutorService worker;
    private final String prefix;
    private final Logger logger;

    public Database(Settings.DatabaseSettings settings, Logger logger) {
        this.prefix = settings.tablePrefix();
        this.logger = logger;

        HikariConfig config = new HikariConfig();
        config.setPoolName("FlashFishing");
        config.setDriverClassName("org.mariadb.jdbc.Driver");
        config.setJdbcUrl("jdbc:mariadb://" + settings.host() + ":" + settings.port() + "/" + settings.name());
        config.setUsername(settings.user());
        config.setPassword(settings.password());
        // alles läuft über den einen Worker-Thread (auch das Laden beim Login), die zweite Verbindung ist Reserve
        config.setMaximumPoolSize(2);
        config.setMinimumIdle(1);
        config.setConnectionTimeout(5000);
        config.addDataSourceProperty("socketTimeout", "15000");
        settings.properties().forEach(config::addDataSourceProperty);

        this.source = new HikariDataSource(config);
        this.worker = Executors.newSingleThreadExecutor(runnable -> {
            Thread thread = new Thread(runnable, "FlashFishing-DB");
            thread.setDaemon(true);
            return thread;
        });
    }

    public String table(String name) {
        return prefix + name;
    }

    public <T> CompletableFuture<T> query(SqlCall<T> call) {
        return CompletableFuture.supplyAsync(() -> {
            try (Connection connection = source.getConnection()) {
                return call.run(connection);
            } catch (SQLException e) {
                throw new CompletionException(e);
            }
        }, worker);
    }

    public CompletableFuture<Void> execute(SqlTask task) {
        return query(connection -> {
            task.run(connection);
            return null;
        });
    }

    /** Schreibvorgänge, bei denen niemand auf das Ergebnis wartet. Fehler landen in der Konsole. */
    public void write(String what, SqlTask task) {
        execute(task).exceptionally(error -> {
            logger.severe("Speichern fehlgeschlagen (" + what + "): " + rootMessage(error));
            return null;
        });
    }

    public void createTables() {
        execute(connection -> {
            try (Statement st = connection.createStatement()) {
                st.executeUpdate("""
                        CREATE TABLE IF NOT EXISTS %s (
                            uuid CHAR(36) NOT NULL PRIMARY KEY,
                            name VARCHAR(16) NOT NULL,
                            xp BIGINT NOT NULL DEFAULT 0,
                            catches INT NOT NULL DEFAULT 0,
                            INDEX idx_xp (xp)
                        )""".formatted(table("players")));
                st.executeUpdate("""
                        CREATE TABLE IF NOT EXISTS %s (
                            player_uuid CHAR(36) NOT NULL,
                            fish_id VARCHAR(32) NOT NULL,
                            amount INT NOT NULL,
                            best_size DECIMAL(6,1) NOT NULL,
                            first_caught BIGINT NOT NULL,
                            PRIMARY KEY (player_uuid, fish_id),
                            INDEX idx_fish_size (fish_id, best_size)
                        )""".formatted(table("fishbook")));
                // jeder gefangene Fisch einzeln, damit man ihn nur einmal verkaufen kann
                st.executeUpdate("""
                        CREATE TABLE IF NOT EXISTS %s (
                            id CHAR(36) NOT NULL PRIMARY KEY,
                            player_uuid CHAR(36) NOT NULL,
                            fish_id VARCHAR(32) NOT NULL,
                            size DECIMAL(6,1) NOT NULL,
                            caught_at BIGINT NOT NULL,
                            sold_at BIGINT NULL,
                            sold_by CHAR(36) NULL,
                            INDEX idx_player (player_uuid)
                        )""".formatted(table("catches")));
                st.executeUpdate("""
                        CREATE TABLE IF NOT EXISTS %s (
                            id INT NOT NULL AUTO_INCREMENT PRIMARY KEY,
                            starts_at BIGINT NOT NULL,
                            ends_at BIGINT NOT NULL,
                            mode VARCHAR(16) NOT NULL,
                            target_fish VARCHAR(32) NULL,
                            finished TINYINT(1) NOT NULL DEFAULT 0,
                            UNIQUE KEY uq_start (starts_at)
                        )""".formatted(table("contests")));
                st.executeUpdate("""
                        CREATE TABLE IF NOT EXISTS %s (
                            contest_id INT NOT NULL,
                            player_uuid CHAR(36) NOT NULL,
                            name VARCHAR(16) NOT NULL,
                            score DOUBLE NOT NULL,
                            catches INT NOT NULL,
                            reached_at BIGINT NOT NULL,
                            place INT NULL,
                            PRIMARY KEY (contest_id, player_uuid)
                        )""".formatted(table("contest_entries")));
            }
        }).join();
    }

    public void close() {
        worker.shutdown();
        try {
            if (!worker.awaitTermination(10, TimeUnit.SECONDS)) {
                logger.warning("Nicht alle Daten konnten rechtzeitig gespeichert werden");
                worker.shutdownNow();
            }
        } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
        }
        source.close();
    }

    public static void transaction(Connection connection, Work work) throws SQLException {
        boolean autoCommit = connection.getAutoCommit();
        connection.setAutoCommit(false);
        try {
            work.run();
            connection.commit();
        } catch (SQLException | RuntimeException e) {
            connection.rollback();
            throw e;
        } finally {
            connection.setAutoCommit(autoCommit);
        }
    }

    public static String rootMessage(Throwable error) {
        Throwable cause = error;
        while (cause.getCause() != null && cause != cause.getCause()) {
            cause = cause.getCause();
        }
        return cause.getClass().getSimpleName() + ": " + cause.getMessage();
    }
}
