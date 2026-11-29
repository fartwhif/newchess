import { Board } from "../board";
import { Piece } from "../piece";
import { Util } from "../util";
import { Blank } from "./blank";

export class Queen extends Piece {
  constructor(coords: string, type: string) {
    super(coords, type);
  }
  canMove(stageId: string, board: Board) {
    // movement validation in normalized space
    var state = board.state.asPerspective(this.color);
    var me = state.findOne((piece) => piece.selected);
    var target = state.findOne((piece) => piece.targeted);
    var hasTarget = !(target instanceof Blank);
    var cMe = me.coords;
    var cTgt = target.coords;

    var ncTgt = Util.CoordsToNormalizedNumeric(cTgt);
    var ncMe = Util.CoordsToNormalizedNumeric(cMe);

    var meX = ncMe[0];
    var meY = ncMe[1];

    var tgtX = ncTgt[0];
    var tgtY = ncTgt[1];

    var ranks = tgtY - meY;
    var files = tgtX - meX;

    var aRanks = Math.abs(ranks);
    var aFiles = Math.abs(files);

    var i = 0;

    if (hasTarget && target.color == me.color) {
      return false;
    }
    var valid = false;
    if (
      (aRanks == 0 && aFiles == 1) ||
      (aRanks == 1 && aFiles == 0) ||
      (aRanks == 1 && aFiles == 1) ||
      (aRanks == 0 && aFiles == 0)
    ) {
      //king
      valid = true;
    }
    else if (aRanks > 1 && aFiles > 1) {
      //bishop
      if (aRanks == aFiles) {
        //bishop
        if (ranks > 0) {
          for (i = 1; i < ranks; i++) {
            var piece: Piece | null = null;
            if (files > 0) {
              piece = state.normalizedGet(ncMe[0] + i, ncMe[1] + i);
            } else {
              piece = state.normalizedGet(ncMe[0] - i, ncMe[1] + i);
            }
            if (!(piece instanceof Blank)) {
              return false;
            }
          }
        }
        if (ranks < 0) {
          for (i = ranks + 1; i < 0; i++) {
            var piece: Piece | null = null;
            if (files > 0) {
              piece = state.normalizedGet(ncMe[0] - i, ncMe[1] + i);
            } else {
              piece = state.normalizedGet(ncMe[0] + i, ncMe[1] + i);
            }
            if (!(piece instanceof Blank)) {
              return false;
            }
          }
        }
        valid = true;
      }
    }
    else if ((aRanks == 0 && aFiles > 1) || (aRanks > 1 && aFiles == 0)) {
      //rook
      if (ranks > 0) {
        for (i = 1; i < ranks; i++) {
          var piece: Piece | null = state.normalizedGet(ncMe[0], ncMe[1] + i);
          if (!(piece instanceof Blank)) {
            return false;
          }
        }
      }
      if (ranks < 0) {
        for (i = ranks + 1; i < 0; i++) {
          var piece: Piece | null = state.normalizedGet(ncMe[0], ncMe[1] + i);
          if (!(piece instanceof Blank)) {
            return false;
          }
        }
      }
      if (files > 0) {
        for (i = 1; i < files; i++) {
          var piece: Piece | null = state.normalizedGet(ncMe[0] + i, ncMe[1]);
          if (!(piece instanceof Blank)) {
            return false;
          }
        }
      }
      if (files < 0) {
        for (i = files + 1; i < 0; i++) {
          var piece: Piece | null = state.normalizedGet(ncMe[0] + i, ncMe[1]);
          if (!(piece instanceof Blank)) {
            return false;
          }
        }
      }
      valid = true;
    }

    return valid;
  }
}
