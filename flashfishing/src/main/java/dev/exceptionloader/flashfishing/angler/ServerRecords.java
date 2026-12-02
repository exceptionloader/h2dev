package dev.exceptionloader.flashfishing.angler;

import dev.exceptionloader.flashfishing.storage.AnglerStore.RecordHolder;
import org.jspecify.annotations.Nullable;

import java.util.Map;
import java.util.UUID;
import java.util.concurrent.ConcurrentHashMap;

/** Größter Fang pro Art auf dem ganzen Server, fürs Fischbuch und für Ansagen. */
public final class ServerRecords {

    /** {@code previous} ist null, wenn es der erste Fang dieser Art überhaupt war. */
    public record Result(boolean record, @Nullable RecordHolder previous) {
        static final Result NONE = new Result(false, null);

        public boolean beaten() {
            return record && previous != null;
        }
    }

    private final Map<String, RecordHolder> records = new ConcurrentHashMap<>();

    public void replaceAll(Map<String, RecordHolder> loaded) {
        records.clear();
        records.putAll(loaded);
    }

    public @Nullable RecordHolder get(String fishId) {
        return records.get(fishId);
    }

    public Result offer(String fishId, double size, UUID holder, String name) {
        Result[] result = {Result.NONE};
        records.compute(fishId, (id, current) -> {
            if (current != null && current.size() >= size) {
                return current;
            }
            result[0] = new Result(true, current);
            return new RecordHolder(fishId, size, holder, name);
        });
        return result[0];
    }
}
